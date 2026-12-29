import test from "node:test";
import assert from "node:assert/strict";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {mkdtempSync} from "node:fs";
process.env.ZJU_DATA_DIR = mkdtempSync(join(tmpdir(),"bx-test-"));
const {processApplication,supplementCommands} = await import("../lib/zdbk/supplement.ts");
const section = "(2026-2027-2)-DEMO-001";
const row = {xkkh:section,lb:"0",sqqrmc:"待审"};
function mock(mode) {
  const fields={xn:"2026-2027",xq:"2",xxq:"春",xkkh:mode==="mismatch"?"other":section,
    id:"",sfctId:mode==="conflict"?"1":"0",sfmt:"0",jcyd:"",lxdh:""};
  const html=Object.entries(fields).map(([k,v])=>'<input id="'+k+'" value="'+v+'">').join("")+'<textarea placeholder="限100字内" id="sqly"></textarea>';
  return {
    su:"test",writes:0,url:path=>path+"?test",
    get:async()=>({status:200,body:'<table id="appliedGrid"></table>'+(mode==="closed"?"":'<a data-sqlx="0"></a>')}),
    async postJson(path,params){
      if(path.includes("PreApply")){assert.equal(params.cxlb,"kcmc");assert.equal(params.lb,"0");return {items:[row],totalResult:"1"};}
      if(path.includes("Check"))return {flag:mode==="refused"?"0":"1"};
      if(path.includes("Ysqkc"))return mode==="duplicate" || (this.writes && mode!=="unknown")?[row]:[];
      throw Error("unexpected");
    },
    postForm:async()=>({status:200,body:mode==="missing"?"":html}),
    async postOnce(path,data){
      this.writes++;
      this.data=data;
      if(mode==="timeout" || mode==="unknown")throw Error("timeout");
      return {status:200,body:"success"};
    }
  };
}
test("未确认且无写授权时不建立会话",async()=>{
  delete process.env.ZJU_ALLOW_WRITE;
  await assert.rejects(async()=>supplementCommands.apply.run({course:"DEMO",section,reason:"测试"},[]),e=>e.code==="WRITE_GATE_CLOSED");
});
test("按表单提示限制理由字数，超长不提交",async()=>{
  const z=mock("preview");
  const result=await processApplication(z,"DEMO",section,false,"字".repeat(100));
  assert.equal(result.maxLength,100);
  await assert.rejects(processApplication(z,"DEMO",section,true,"字".repeat(101)),/上限/);
  assert.equal(z.writes,0);
});
for(const mode of ["closed","refused","conflict","mismatch","missing","duplicate","preview","success","timeout","unknown"]){
  test(mode,async()=>{
    process.env.ZJU_ALLOW_WRITE="1";
    const z=mock(mode);
    const apply=()=>processApplication(z,"DEMO",section,mode!=="preview","测试","10000000000");
    if(["closed","refused","conflict","mismatch","missing","unknown"].includes(mode))await assert.rejects(apply,mode==="unknown"?/切勿重发/:/入口|预检|冲突|班号|字段/);
    else assert.equal((await apply()).status,mode==="duplicate"?"already_recorded":mode==="preview"?"preview":"recorded");
    assert.equal(z.writes,["success","timeout","unknown"].includes(mode)?1:0);
    if(z.writes)assert.equal(z.data.xkkh,section);
  });
}
