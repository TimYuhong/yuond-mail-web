import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { normalizeAutoCreation, setAliasAutoCreation } from "../src/api/admin.js";

test("generation task exposes durable target and completed progress", () => {
  const state = normalizeAutoCreation({enabled:false, task_id:"task-1", target_count:40, completed_count:40, task_state:"completed", status:"completed"});
  assert.equal(state.taskId,"task-1");
  assert.equal(state.targetCount,40);
  assert.equal(state.completedCount,40);
  assert.equal(state.taskState,"completed");
  assert.equal(state.enabled,false);
});

test("submit sends target, stop never submits a replacement goal", async () => {
  const requests=[];
  globalThis.fetch=async (url, options)=>{requests.push(JSON.parse(options.body));return new Response(JSON.stringify({data:{enabled:requests.length===1}}),{status:200,headers:{"Content-Type":"application/json"}})};
  await setAliasAutoCreation(45,true,"csrf",40);
  await setAliasAutoCreation(45,false,"csrf",99);
  assert.deepEqual(requests,[{enabled:true,target_count:40},{enabled:false}]);
});

test("task UI requires explicit submit and shows completion separately from mailbox total", async () => {
  const source=await readFile(new URL('../src/views/AccountDetailView.vue',import.meta.url),'utf8');
  assert.match(source,/每小时 5 次/);
  assert.match(source,/本次目标数量/);
  assert.match(source,/提交生成任务/);
  assert.match(source,/停止任务/);
  assert.match(source,/autoCreation\.completedCount/);
  assert.match(source,/autoCreation\.targetCount/);
  assert.match(source,/目标已完成/);
  assert.match(source,/desiredEnabled \? generationTargetCount\.value : undefined/);
  assert.match(source,/最短 5 分钟/);
  assert.doesNotMatch(source,/每小时安排 20 次/);
});

