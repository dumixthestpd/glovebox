import type { App } from 'obsidian';

import { liveReviews, registerReview, remainingReviews, reviewBounds, watchReviews } from '@/features/chat/LiveReviews';

test('waiting edits are available across tabs and isolated by app until closed', () => {
  const app = {} as App;
  const notify = jest.fn();
  const unsubscribe = watchReviews(app,notify);
  const edit = {path:'Course.md', reveal:jest.fn()};
  const close = registerReview(app,edit);
  expect(liveReviews(app)).toEqual([edit]);
  expect(liveReviews({} as App)).toHaveLength(0);
  liveReviews(app)[0].reveal();
  expect(edit.reveal).toHaveBeenCalledTimes(1);
  close();
  close();
  expect(liveReviews(app)).toHaveLength(0);
  expect(notify).toHaveBeenCalledTimes(2);
  unsubscribe();
  registerReview(app,edit)();
  expect(notify).toHaveBeenCalledTimes(2);
});

test('the panel fits between the editor header and the visible keyboard', () => {
  expect(reviewBounds(116,896,0,896)).toEqual({top:122,height:768});
  expect(reviewBounds(116,896,0,490)).toEqual({top:122,height:362});
  expect(reviewBounds(-72,680,90,420)).toEqual({top:96,height:408});
});

test('deduplicates reopened proposals by id across tabs without hiding other edits to the same note', () => {
  const app = {} as App;
  const one = registerReview(app,{path:'A.md',pendingId:'saved-1',reveal:jest.fn()});
  const two = registerReview(app,{path:'A.md',reveal:jest.fn()});
  const queue = [{id:'saved-1'},{id:'saved-2'}];
  expect(remainingReviews(app,queue)).toEqual([{id:'saved-2'}]);
  one();
  expect(remainingReviews(app,queue)).toEqual(queue);
  two();
});

it('keeps tablet review actions above system navigation without subtracting it twice', () => {
  expect(reviewBounds(116,896,0,896,836)).toEqual({top:122,height:708});
  expect(reviewBounds(116,836,0,896,836)).toEqual({top:122,height:708});
  expect(reviewBounds(116,896,0,490,836)).toEqual({top:122,height:362});
});
