/** @jest-environment jsdom */
import { svgPreview } from '@/remote/SvgPreview';

const drawing='<svg xmlns="http://www.w3.org/2000/svg"><rect width="30" height="20"/><script>alert(1)</script></svg>';
test('only isolated image URLs render untrusted drawings and old URLs are released',()=>{
  URL.createObjectURL=jest.fn().mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second');
  URL.revokeObjectURL=jest.fn();
  const root=document.createElement('div');
  const figure=svgPreview(root,'Proposed',drawing);
  expect(root.querySelector('img')?.src).toBe('blob:first');
  expect(root.querySelector('svg,script,iframe,object,embed')).toBeNull();
  expect(root.textContent).not.toContain('alert');
  figure.update(drawing+' ');
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:first');
  root.querySelector('img')!.dispatchEvent(new Event('error'));
  expect(root.textContent).toMatch(/could not be displayed/i);
  figure.destroy();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:second');
});
