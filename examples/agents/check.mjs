// Independently check completeness and total, rather than blindly approving.
import {createInterface} from 'node:readline';
for await (const line of createInterface({input:process.stdin})) {
  const {context} = JSON.parse(line);
  const {items,count} = context.handoff.previousResult;
  const original = [...new Set(context.workflowInstruction.split(/[；;，,、。\n]+/).map(s=>s.trim()).filter(Boolean))];
  const complete = Array.isArray(items) && items.length === original.length && original.every((v,i)=>items[i]===v);
  const ok = complete && count === original.length && count>0;
  const review = ok ? `已核对 ${count} 项，无遗漏、无重复。` : !complete ? '请按原文重新整理。' : '请补上去重后的条目总数。';
  console.log(JSON.stringify({type:'result',result:{decision:ok?'approved':'rejected',review}}));
  break;
}
