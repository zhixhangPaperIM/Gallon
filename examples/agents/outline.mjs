// A deterministic, offline text worker. No network or filesystem access.
import {createInterface} from 'node:readline';
for await (const line of createInterface({input:process.stdin})) {
  const {instruction,context} = JSON.parse(line);
  const items = Array.from(new Set(instruction.split(/[；;，,、。\n]+/).map(s=>s.trim()).filter(Boolean)));
  const result = {items};
  if (context.handoff?.review) result.count = items.length;
  console.log(JSON.stringify({type:'event',event:'progress',data:{items:items.length}}));
  console.log(JSON.stringify({type:'result',result}));
  break;
}
