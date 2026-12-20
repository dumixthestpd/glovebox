import { menuPlacement } from '@/remote/ComposerMenu';

test.each([160,218])('aligns a %i pixel menu with the ellipsis in the right split',height=>{
  const p=menuPlacement({top:715,bottom:755,right:1265},224,height,{left:640,right:1280,top:24,bottom:896});
  expect(p.y+height).toBe(709);
  expect(p.x+224).toBe(1265);
});

test('keeps a tall menu inside a short split above the keyboard',()=>{
  const p=menuPlacement({top:195,bottom:235,right:299},310,244,{left:10,right:311,top:20,bottom:350});
  expect(p.y).toBe(28);
  expect(p.maxHeight+p.y).toBe(189);
  expect(p.x).toBe(18);
  expect(p.maxWidth).toBe(285);
});

test('flips below a button near the top of the pane',()=>{
  expect(menuPlacement({top:48,bottom:88,right:315},210,160,{left:0,right:330,top:10,bottom:500}).y).toBe(94);
});
