import type { ChatMessage, ToolCallInfo } from '../../src/core/types';

const largeHistory = 320 * 1024;
const omitted = '… [full tool detail on Mac]';

function preview(value:string):string {
  if (value.length<=256) return value;
  return value.slice(0,96).replace(/[\ud800-\udbff]$/,'')+omitted;
}

// A mobile health check shares the history socket. One large frame can
// starve the check before WebKit delivers even the first message.
export function historyForDevice(messages:ChatMessage[]):ChatMessage[] {
  if (Buffer.byteLength(JSON.stringify(messages))<=largeHistory) return messages;
  return messages.map(message=>message.toolCalls?.length
    ? {...message,toolCalls:message.toolCalls.map(compactTool)}
    : message);
}

function compactValue(value:unknown):unknown {
  if (typeof value==='string') return preview(value);
  if (Array.isArray(value)) return value.map(compactValue);
  if (!value || typeof value!=='object') return value;
  return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,compactValue(item)]));
}

function compactTool(tool:ToolCallInfo):ToolCallInfo {
  const input=Object.fromEntries(Object.entries(tool.input ?? {}).map(([name,value])=>
    [name,name==='questions'?value:compactValue(value)]));
  const result={...tool,input};
  if (typeof tool.result==='string') result.result=preview(tool.result);
  if (tool.subagent) {
    result.subagent={...tool.subagent,toolCalls:tool.subagent.toolCalls.map(compactTool)};
    if (typeof tool.subagent.prompt==='string') result.subagent.prompt=preview(tool.subagent.prompt);
    if (typeof tool.subagent.description==='string') result.subagent.description=preview(tool.subagent.description);
    if (typeof tool.subagent.result==='string') result.subagent.result=preview(tool.subagent.result);
  }
  if (tool.diffData && Buffer.byteLength(JSON.stringify(tool.diffData))>8192) {
    delete result.diffData;
    result.result=(result.result??'')+omitted;
  }
  return result;
}
