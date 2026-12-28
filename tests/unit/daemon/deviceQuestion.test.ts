import { askDevice, disconnectedQuestion } from '../../../daemon/src/deviceQuestion';

function example() {
  return {
    online: jest.fn(()=>true),
    active: jest.fn(()=>true),
    wait: jest.fn(async (_ms:number)=>{}),
    send: jest.fn(async (_ms:number):Promise<unknown>=>({coverage:'Keep the diagram'})),
  };
}

test('an editorial question is re-presented to its own device on reconnection with the original deadline',async()=>{
  const link=example();
  let now=0;
  link.online.mockReturnValueOnce(true).mockReturnValueOnce(false);
  link.send.mockResolvedValueOnce(disconnectedQuestion);
  link.wait.mockImplementationOnce(async()=>{now+=1234;});
  expect(await askDevice(link,5000,()=>now)).toEqual({coverage:'Keep the diagram'});
  expect(link.send.mock.calls).toEqual([[5000],[3766]]);
});

test('a dismissed question stays dismissed',async()=>{
  const link=example();
  link.send.mockResolvedValue(null);
  expect(await askDevice(link,5000)).toBeNull();
  expect(link.send).toHaveBeenCalledTimes(1);
});

test('cancellation, expired time, and a different turn never imply an answer',async()=>{
  const link=example();
  link.online.mockReturnValue(false);
  link.wait.mockImplementationOnce(async()=>{link.active.mockReturnValue(false);});
  expect(await askDevice(link,5000)).toBeNull();
  expect(link.send).not.toHaveBeenCalled();
  link.active.mockReturnValue(true);
  let now=1;
  link.wait.mockImplementationOnce(async()=>{now+=5000;});
  expect(await askDevice(link,5000,()=>now)).toBeNull();
  expect(link.send).not.toHaveBeenCalled();
});
