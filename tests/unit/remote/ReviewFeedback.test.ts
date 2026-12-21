import type { FeedbackInput, PendingItem, PendingSummary } from '@/remote/pendingTypes';
import { ReviewFeedback } from '@/remote/ReviewFeedback';

const draft=(id:string):PendingSummary=>({id,path:id+'.md',created:1,action:'replace',batch:false,uncertain:false});
const message=(id:string):FeedbackInput=>({key:id,chat:'A',comment:'Fix '+id,context:'{"path":"'+id+'.md"}'});
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));

function setup(){
  const local=new Map<string,FeedbackInput>();
  const mac=new Map<string,FeedbackInput>();
  let online=true, busy=true, current='A';
  const upload=jest.fn(async(id:string,feedback:FeedbackInput)=>{mac.set(id,feedback);});
  const send=jest.fn(async(_id:string,_feedback:FeedbackInput)=>{busy=true;});
  const queue=new ReviewFeedback({
    read:id=>local.get(id), save:(id,data)=>{if(data)local.set(id,data);else local.delete(id);},
    upload,send,online:()=>online,ready:chat=>!busy && chat===current,
    get:async id=>({feedback:{...mac.get(id),state:'queued',created:1}} as PendingItem),
    refresh:jest.fn(),changed:jest.fn(),error:jest.fn(),
  });
  const rows=()=>Array.from(mac,([id,f],i)=>({...draft(id),feedback:{...f,created:i,state:'queued' as const}}));
  return {queue,local,mac,send,upload,rows,connect:(v:boolean)=>{online=v;},idle:()=>{busy=false;},switchTo:(v:string)=>{current=v;}};
}

it('uploads both reviews immediately while busy and sends distinct turns only to their own chat',async()=>{
  const s=setup();
  s.queue.submit('a',message('a')); s.queue.submit('b',message('b'));
  expect(s.upload).toHaveBeenCalledTimes(2);
  await tick();
  s.queue.update(s.rows());
  expect(s.send).not.toHaveBeenCalled();
  s.idle();s.switchTo('B');s.queue.update(s.rows());await tick();
  expect(s.send).not.toHaveBeenCalled();
  s.switchTo('A');s.queue.update(s.rows());await tick();
  expect(s.send.mock.calls.map(c=>c[0])).toEqual(['a']);
  s.mac.delete('a');s.idle();s.queue.update(s.rows());await tick();
  expect(s.send.mock.calls.map(c=>c[0])).toEqual(['a','b']);
  s.queue.dispose();
});

it('persists unsent feedback, resumes on reconnect and deduplicates refreshes',async()=>{
  const s=setup();s.connect(false);
  s.queue.submit('a',message('a'));
  expect(s.local.get('a')).toEqual(message('a'));
  expect(s.upload).not.toHaveBeenCalled();
  s.connect(true);s.queue.update([draft('a')]);s.queue.update([draft('a')]);
  await tick();
  expect(s.upload).toHaveBeenCalledTimes(1);
  s.queue.update(s.rows());
  expect(s.local.size).toBe(0);
  s.queue.dispose();
});

it('allows explicit retry when the chat never claimed the feedback',async()=>{
  const s=setup();
  s.queue.submit('a',message('a'));
  await tick();
  s.idle();
  s.send.mockRejectedValueOnce(new Error('offline'));
  s.queue.update(s.rows());await tick();
  s.queue.update(s.rows());await tick();
  expect(s.queue.canRetry('a')).toBe(true);
  expect(s.send).toHaveBeenCalledTimes(1);
  s.queue.retry('a');await tick();
  expect(s.send).toHaveBeenCalledTimes(2);
  s.queue.dispose();
});

it('does not dispatch a reviewed item after the owner switches chats during a fetch',async()=>{
  const s=setup();
  s.queue.submit('a',message('a'));await tick();
  s.idle();s.queue.update(s.rows());s.switchTo('B');await tick();
  expect(s.send).not.toHaveBeenCalled();
  s.queue.dispose();
});
