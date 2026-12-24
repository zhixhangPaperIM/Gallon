import {createInterface} from 'node:readline';
for await (const line of createInterface({input:process.stdin})) {
  const {context} = JSON.parse(line);
  const {items,count} = context.handoff.previousResult;
  console.log(JSON.stringify({type:'result',result:{items,count,text:items.map((s,i)=>`${i+1}. ${s}`).join('\n')}}));
  break;
}
