import { applyPatch, type StructuredPatch, structuredPatch } from 'diff';

export function isText(path:string) {
  return /\.(md|txt|canvas|base|json[cl]?|json5|ya?ml|csv|tsv|xml|html?|s?css|less|[cm]?[jt]sx?|py|tex|bib|svg|toml|ini|log|rst|org|mdx|sql|sh|excalidraw|c|cpp|cc|h|hpp|go|rs|java|kt|swift|r|rb|lua|php|vue|svelte|conf|cfg|properties|gradle|zsh|bash|diff|patch)$/i.test(path);
}

export function decodeText(bytes:Uint8Array) {
  const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  if (value.includes('\0')) throw new Error('This file contains binary data. Request a UTF-8 text edit.');
  return value;
}

export function makePatch(original:string,draft:string) {
  const patch=structuredPatch('source','draft',original,draft,undefined,undefined,{context:3,timeout:400});
  if (!patch || patchText(original,patch)!==draft) throw new Error('Split this edit into smaller sections.');
  return patch;
}

export function patchText(source:string,patch:StructuredPatch) {
  const result=applyPatch(source,patch,{fuzzFactor:0,autoConvertLineEndings:false});
  if (result===false) throw new Error('The edited lines changed. Request a fresh patch against the current file.');
  return result;
}
