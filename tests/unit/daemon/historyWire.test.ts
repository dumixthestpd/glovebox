import { historyForDevice } from '../../../daemon/src/historyWire';
import type { ChatMessage } from '../../../src/core/types';

const entry:ChatMessage={id:'1',role:'assistant',timestamp:1,content:'Keep this answer',
  contentBlocks:[{type:'tool_use',toolId:'t'},{type:'text',content:'Keep this answer'}],
  toolCalls:[{id:'t',name:'read',status:'completed',input:{path:'example'},result:'Data'}]};

test('ordinary history stays intact',()=>{
  expect(historyForDevice([entry])).toStrictEqual([entry]);
});

test('large history keeps all turns in order and does not mutate original tool records',()=>{
  const source=Array.from({length:80},(_,i):ChatMessage=>({...entry,id:String(i),
    toolCalls:[{...entry.toolCalls![0],input:{path:'sample.md',text:'x'.repeat(4096)},result:'📝'.repeat(2000)}]}));
  const saved=JSON.stringify(source);
  const out=historyForDevice(source);
  expect(JSON.stringify(source)).toBe(saved);
  expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(Buffer.byteLength(saved)/8);
  const text=({id,content,contentBlocks}:ChatMessage)=>({id,content,contentBlocks});
  expect(out.map(text)).toEqual(source.map(text));
  expect(out[0].toolCalls![0]).toMatchObject({name:'read',id:'t',status:'completed',input:{path:'sample.md'}});
  expect(out[0].toolCalls![0].result).toContain('Mac');
  expect(out[0].toolCalls![0].result).not.toMatch(/[\ud800-\udfff]$/);
});

test('historical questions stay structured and nested tools are bounded',()=>{
  const questions=[{question:'q'.repeat(300),options:[{label:'abc'}]}];
  const tool={...entry.toolCalls![0],input:{questions,arguments:{text:'x'.repeat(900000)}},subagent:{
    id:'a',description:'task',prompt:'p'.repeat(10000),isExpanded:false,status:'completed' as const,toolCalls:[{...entry.toolCalls![0],result:'log'.repeat(160000)}]}};
  const [response]=historyForDevice([{...entry,toolCalls:[tool]}]);
  expect(JSON.stringify(response).length).toBeLessThan(3000);
  expect(response.toolCalls![0].input.questions).toEqual(questions);
  expect(response.toolCalls![0].subagent?.toolCalls[0].result?.length).toBeLessThan(256);
});
