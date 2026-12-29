import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { bool, command, str, type Flags } from "../core/command.ts";
import { BadResponse, ConfigError, RemoteRejected, WriteGateClosed } from "../core/errors.ts";
import { writeAllowed } from "../core/env.ts";
import { fileJournal } from "../core/journal.ts";
import { openZdbk, type Zdbk } from "./client.ts";
import { invalidateScheduleCache } from "./kbcx.ts";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
function elements(node: Node): Element[] {
  return [...("tagName" in node ? [node] : []),
    ...("childNodes" in node ? node.childNodes.flatMap(elements) : [])];
}
function attr(e: Element, name: string) {
  return e.attrs.find(a => a.name === name)?.value;
}
function content(e: Node): string {
  return "value" in e ? e.value : "childNodes" in e ? e.childNodes.map(content).join("") : "";
}
function value(e: Element): string {
  if (e.tagName === "textarea") return content(e);
  if (e.tagName === "select") {
    const opts = elements(e).filter(o => o.tagName === "option");
    const o = opts.find(o => attr(o,"selected") !== undefined) ?? opts[0];
    return o ? attr(o,"value") ?? content(o) : "";
  }
  return attr(e,"value") ?? "";
}

const url = (z: Zdbk, action: string) => z.url("xsbtx/xsbtx_" + action + ".html","N253540");
async function status(z: Zdbk) {
  const res = await z.get(url(z,"cxXsbtxIndex"));
  const tags = elements(parseFragment(res.body));
  if (res.status !== 200 || !tags.some(e => attr(e,"id") === "appliedGrid"))
    throw new BadResponse("无法识别补退选首页，请核对教务网页");
  const normalOpen = tags.some(e => attr(e,"data-sqlx") === "0" && e.tagName === "a");
  return {normalOpen, message: normalOpen ? "普通补选入口可见，资格以预检为准" : "普通补选入口未显示"};
}

type Row = Record<string,unknown>;
async function rows(z: Zdbk, code?: string) {
  const out: Row[] = [];
  const seen = new Set<string>();
  for (let page=1; page<=100; page++) {
    // 无分页的审核表返回数组，部分教学班表返回 jqGrid 分页对象。
    const raw = await z.postJson<Row[] | {items:Row[],totalResult?:number|string}>(
      url(z,code ? "cxPreApplyList" : "cxYsqkcList") + (code ? "" : "&doType=query"),
      { ...(code ? {doType:"query", kcdm:code, sqlx:"0",cxlb:"kcmc",sksj:"",lb:"0"} : {}),
        "queryModel.showCount":"50", "queryModel.currentPage":String(page) });
    const items = Array.isArray(raw) ? raw : raw?.items;
    if (!Array.isArray(items)) throw new BadResponse("未识别的补选列表格式");
    for (const item of items) {
      const key = String(item.xkkh || "");
      if (!key || seen.has(key)) throw new BadResponse("班号缺失或分页重复，请核对网页");
      seen.add(key);
      out.push(item);
    }
    if (Array.isArray(raw) || out.length === Number(raw.totalResult ?? items[0]?.totalResult ?? items.length)) return out;
    if (!items.length) break;
  }
  throw new BadResponse("补选列表不完整，暂停操作");
}
function view(r: Row) {
  return {section:r.xkkh,course:r.kcmc,teacher:r.jsxm,term:r.xxq,time:r.sksj,location:r.skdd,
    credits:r.xf,capacity:r.rl,enrolled:r.yxrs,applicants:r.bxrs,category:r.lb,
    reviewCode:r.sqqr,review:r.sqqrmc};
}
export function readForm(html: string, section: string) {
  const tags = elements(parseFragment(html));
  function field(id:string) {
    const found = tags.filter(e => attr(e,"id") === id);
    if (found.length !== 1) throw new BadResponse("表单字段缺失或重复，请核对网页：" + id);
    return found[0]!;
  }
  const data: Record<string,string> = {};
  for (const key of ["xkkh","xn","xq","xxq","id","sfmt","jcyd"]) data[key] = value(field(key));
  if (data.xkkh !== section || !data.xn || !data.xq || !data.xxq)
    throw new BadResponse("申请表班号或学期不符");
  const conflict = field("sfctId");
  data.sfct = value(conflict);
  if (!["0","否","无"].includes(data.sfct) || /^(是|有|冲突)$/.test(content(conflict).trim())
      || !["","0","否","无"].includes(data.sfmt!))
    throw new RemoteRejected("冲突、免听或未识别的表单状态，请在网页核对");
  for (const id of ["sqly","lxdh"]) {
    const e = field(id);
    if (attr(e,"disabled") !== undefined || attr(e,"readonly") !== undefined)
      throw new BadResponse("表单不可编辑，请核对网页");
  }
  if (tags.some(e => ["checkbox","radio"].includes(attr(e,"type") ?? "") && attr(e,"checked") === undefined))
    throw new BadResponse("表单含未确认选项，请在网页核对");
  const reason = field("sqly");
  const limits = [Number(attr(reason,"maxlength")),Number(attr(reason,"placeholder")?.match(/限\s*(\d+)\s*字/)?.[1])].filter(n=>n>0);
  return {data,maxLength:limits.length ? Math.min(...limits) : 0};
}

export async function processApplication(z: Zdbk, code:string, section:string, submit:boolean,
  reason="", phone="") {
  if (!(await status(z)).normalOpen) throw new RemoteRejected("普通补选入口未显示");
  const target = (await rows(z,code)).find(r=>r.xkkh === section);
  if (!target || !section.includes("-"+code+"-")) throw new ConfigError("请从当前课程的补选列表选择完整班号");
  const existing = (await rows(z)).filter(r=>r.xkkh === section || r.kcdm === code || String(r.xkkh).includes("-"+code+"-"));
  if (existing.length) return {status:"already_recorded", records:existing.map(view)};
  const check = await z.postJson<Row>(url(z,"cxCheckNormalBxApply"),{xkkh:section});
  const flag = String(check.flag);
  if (!["1","2"].includes(flag)) throw new RemoteRejected(String(check.msg || "未通过补选预检"));
  const res = await z.postForm(url(z,"cxXsbtxTable"),{xkkh:section,czlb:flag});
  if (res.status !== 200) throw new BadResponse("无法加载补选表单");
  const {data,maxLength} = readForm(res.body,section);
  if (maxLength && reason.length > maxLength) throw new ConfigError("申请理由超过表单字数上限 "+maxLength);
  if (!submit) return {status:"preview",target:view(target),flag,maxLength:maxLength||null};
  if (!writeAllowed()) throw new WriteGateClosed("普通补选");
  if (!reason.trim() || !/^1\d{10}$/.test(phone)) throw new ConfigError("需要申请理由和有效手机号");
  const journal = fileJournal("zdbk");
  journal.append({action:"supplement",section,stage:"before",at:new Date().toISOString()});
  let acknowledged = false;
  try {
    const r = await z.postOnce(url(z,"zjXsbxApply"),{...data,sqly:reason,lxdh:phone});
    acknowledged = r.status === 200 && ["success",'"success"'].includes(r.body.trim());
  } catch { /* 结果不明时只回查，不能重发 */ }
  let record: Row | undefined;
  try { record = (await rows(z)).find(r=>r.xkkh === section && r.lb !== "T"); } catch { /* unknown */ }
  journal.append({section,acknowledged,recorded:!!record,at:new Date().toISOString()});
  if (!record) throw new BadResponse("未核实申请结果，切勿重发，请回查补选列表",{section,acknowledged});
  invalidateScheduleCache(z.su);
  return {status:"recorded",record:view(record),acknowledged};
}

async function use<T>(fn:(z:Zdbk)=>Promise<T>) {
  const z = await openZdbk();
  try { return await fn(z); } finally { z.close(); }
}
const course = {description:"课程代码",required:true};
const section = {description:"补选列表中的完整班号",required:true};
function run(f:Flags,submit:boolean) {
  const code = str(f,"course").trim(), id = str(f,"section").trim();
  if (!code || !id) throw new ConfigError("需要课程代码与班号");
  return use(z=>processApplication(z,code,id,submit,String(f.reason ?? "").trim(),
    submit ? process.env.ZJU_SUPPLEMENT_PHONE?.trim() ?? "" : ""));
}
export const supplementCommands = {
  status:command("查看普通补选入口是否显示",{},()=>use(status)),
  list:command("本人补退选申请和审核状态",{},()=>use(async z=>({records:(await rows(z)).map(view)}))),
  sections:command("查询普通补选教学班及申请人数",{course},f=>use(async z=>{
    if (!(await status(z)).normalOpen) throw new RemoteRejected("普通补选入口未显示");
    return {sections:(await rows(z,str(f,"course").trim())).map(view)};
  })),
  check:command("只读校验资格和表单，不提交",{course,section},f=>run(f,false)),
  apply:command("普通补选，手机号从 ZJU_SUPPLEMENT_PHONE 读取",{course,section,
    reason:{description:"申请理由",required:true},
    "dry-run":{description:"仅预检",type:"boolean"},
    confirm:{description:"确认提交，需要 ZJU_ALLOW_WRITE=1",type:"boolean"}},f=>{
      const preview = bool(f,"dry-run");
      if (preview && bool(f,"confirm")) throw new ConfigError("预检和确认不能并用");
      if (!preview && (!bool(f,"confirm") || !writeAllowed())) throw new WriteGateClosed("普通补选");
      return run(f,!preview);
    })
};
