// Review drawings in the browser's image context. Never insert an uploaded
// document into the Obsidian DOM or navigate to its object URL.
export function svgPreview(root:HTMLElement,label:string,source:string) {
  const figure=root.createEl('figure',{cls:'pocket-codex-svg-figure'});
  const img=figure.createEl('img');
  img.alt=label;
  img.draggable=false;
  const message=figure.createEl('small',{text:'The drawing could not be displayed. Check the SVG source.'});
  img.onerror=()=>{img.hidden=true;message.hidden=false;};
  let url:string|undefined;
  let last:string|undefined;
  function update(text:string) {
    if (last===text) return;
    last=text;
    if (url) URL.revokeObjectURL(url);
    url=URL.createObjectURL(new Blob([text],{type:'image/svg+xml'}));
    message.hidden=true;
    img.hidden=false;
    img.src=url;
  }
  update(source);
  return {update,destroy(){
    img.onerror=null;
    img.removeAttribute('src');
    if (url) URL.revokeObjectURL(url);
    url=undefined;
    figure.remove();
  }};
}
