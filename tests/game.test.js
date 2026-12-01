import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import {
  activeLayer,
  advanceTime,
  createGame,
  previewLayer,
  selectFood,
  setFieldHeight,
  setPaused,
  trayY,
} from '../src/game.ts';
import { hitTest, matchesTap, PREVIEW_HEIGHT, PREVIEW_Y, projectTrays, slotCenter, trayX } from '../src/geometry.ts';
import { foodNames, levels } from '../src/levels.ts';

const [a, b, c, d, e, f] = [...new Set(levels[0].orders)];
const directions = [-1, 1, -1, 1];
const fieldHeight = 420;

function food(id, type) {
  return { id, type };
}

function tray(id, layers, columnIndex = 0, baseY = 80) {
  return { id, layers, columnIndex, baseY, activeLayerIndex: 0 };
}

function fixture(orders, trays) {
  return {
    id: 99,
    name: 'Проверка движка',
    description: '',
    orders,
    trays,
    columns: directions.map((direction, index) => ({
      index, direction, speed: 15, initialOffset: 16 + 5 * index,
    })),
    witness: [],
  };
}

function newGame(orders, trays, height = fieldHeight) {
  const game = createGame(fixture(orders, trays));
  setFieldHeight(game, height);
  return game;
}

function allFood(trays) {
  return trays.flatMap(({ layers }) => layers.flat().filter(Boolean));
}

function assertBalance(game) {
  const remaining = allFood(game.trays).length;
  const inProgress = game.orders.reduce((sum, order) => sum + (order?.collected ?? 0), 0);
  const expected = allFood(game.level.trays).length;
  assert.equal(remaining + game.storage.length + inProgress + 3 * game.completedOrders, expected);
}

function perform(game, id) {
  const action = selectFood(game, id, true);
  assert.ok(action, `Expected an accepted selection of ${id}`);
  assert.equal(game.status, action.outcome);
  assertBalance(game);
  return action;
}

function itemIds(items) {
  return items.map(item => item?.id ?? null);
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ≠ ${expected}`);
}

function visibleCenter(slot, height) {
  return {
    x: slot.x + slot.width / 2,
    y: (Math.max(0, slot.y) + Math.min(height, slot.y + slot.height)) / 2,
  };
}

test('the first four orders start empty and matching food goes to the leftmost order', () => {
  const game = newGame([a, a, b, c, d], [tray('upper', [[food('one', a), null, null]])]);
  assert.deepEqual(game.orders.map(order => [order.foodType, order.collected]), [
    [a, 0], [a, 0], [b, 0], [c, 0],
  ]);
  assert.equal(game.nextOrderIndex, 4);
  assert.deepEqual(game.storage, []);

  const action = perform(game, 'one');
  assert.deepEqual(game.orders.map(order => order.collected), [1, 0, 0, 0]);
  assert.deepEqual(game.storage, []);
  assert.deepEqual(action.events.find(event => event.kind === 'transfer').to, {
    kind: 'order', slot: 0, position: 0,
  });
});

test('unmatched selections occupy one storage slot each, including three identical items', () => {
  const game = newGame([a, b, c, d], [
    tray('upper', [[food('one', e), food('two', e), food('three', e)]]),
  ]);
  for (const [index, id] of ['one', 'two', 'three'].entries()) {
    const action = perform(game, id);
    assert.deepEqual(action.events.find(event => event.kind === 'transfer').to, {
      kind: 'storage', slot: index,
    });
    assert.equal(game.storage.length, index + 1);
  }

  assert.deepEqual(itemIds(game.storage), ['one', 'two', 'three']);
  assert.equal(game.completedOrders, 0);
  assert.equal(game.status, 'playing');
});

test('a layer stays closed until the current layer is empty and skips empty layers', () => {
  const empty = [null, null, null];
  const game = newGame([a, b, c, d], [tray('upper', [
    empty,
    [food('one', a), food('two', b), null],
    empty,
    [null, food('near', c), food('near-too', d)],
    [food('deep', a), null, null],
  ])]);
  const upper = game.trays[0];

  assert.equal(upper.activeLayerIndex, 1);
  assert.deepEqual(itemIds(previewLayer(upper)), [null, 'near', 'near-too']);
  assert.equal(selectFood(game, 'near', true), null);

  perform(game, 'one');
  assert.equal(upper.activeLayerIndex, 1);
  assert.deepEqual(itemIds(activeLayer(upper)), [null, 'two', null]);
  assert.equal(selectFood(game, 'near', true), null);

  const action = perform(game, 'two');
  assert.deepEqual(
    action.events.filter(event => event.kind === 'layer').map(event => event.index),
    [3],
  );
  assert.equal(upper.activeLayerIndex, 3);
  assert.deepEqual(itemIds(activeLayer(upper)), [null, 'near', 'near-too']);
  assert.deepEqual(itemIds(previewLayer(upper)), ['deep', null, null]);
  assert.equal(selectFood(game, 'deep', true), null);
});

test('an order replacement can complete a second order and fill the following one', () => {
  const game = newGame([a, d, e, f, b, c], [
    tray('storage-food', [
      [food('b-1', b), food('c-1', c), food('b-2', b)],
      [food('b-3', b), null, null],
    ]),
    tray('first-order', [[food('a-1', a), food('a-2', a), food('a-3', a)]]),
  ]);
  const otherOrderIds = game.orders.slice(1).map(order => order.id);

  for (const id of ['b-1', 'c-1', 'b-2', 'b-3', 'a-1', 'a-2']) perform(game, id);
  const action = perform(game, 'a-3');

  assert.equal(game.completedOrders, 2);
  assert.equal(game.nextOrderIndex, 6);
  assert.deepEqual(game.orders.slice(1).map(order => order.id), otherOrderIds);
  assert.equal(game.orders[0].foodType, c);
  assert.equal(game.orders[0].collected, 1);
  assert.deepEqual(game.storage, []);
  const replacements = action.events.filter(event => event.kind === 'order');
  assert.deepEqual(replacements.map(event => event.slot), [0, 0]);
  assert.deepEqual(replacements.map(event => event.replacement.foodType), [b, c]);

  const transfers = action.events.filter(event => event.kind === 'transfer' && event.from.kind === 'storage');
  assert.deepEqual(transfers.map(event => event.item.id), ['b-1', 'b-2', 'b-3', 'c-1']);
  assert.deepEqual(transfers.map(event => event.from.slot), [0, 1, 1, 0]);
});

test('storage compacts left in the original relative order after an automatic transfer', () => {
  const game = newGame([a, d, e, f, b], [
    tray('storage-food', [
      [food('c-first', c), food('b-only', b), food('c-second', c)],
      [food('c-third', c), null, null],
    ]),
    tray('first-order', [[food('a-1', a), food('a-2', a), food('a-3', a)]]),
  ]);

  for (const id of ['c-first', 'b-only', 'c-second', 'c-third', 'a-1', 'a-2', 'a-3']) {
    perform(game, id);
  }

  assert.deepEqual(itemIds(game.storage), ['c-first', 'c-second', 'c-third']);
  assert.equal(game.orders[0].foodType, b);
  assert.equal(game.orders[0].collected, 1);
});

test('a full storage causes defeat only if it remains full after automatic transfers', () => {
  const game = newGame([a, b, c, d], [
    tray('new', [[food('last', e), null, null]]),
    tray('already-stored', [
      [food('a-1', a), food('e-1', e), food('a-2', a)],
      [food('f-1', f), null, null],
    ]),
  ]);

  // Seed the matching inventory of an intermediate state before automatic resolution.
  const stagedTray = game.trays[1];
  game.storage.push(...allFood([stagedTray]));
  for (const layer of stagedTray.layers) layer.fill(null);
  assertBalance(game);

  const action = perform(game, 'last');
  assert.deepEqual(action.events.find(event => event.kind === 'transfer').to, {
    kind: 'storage', slot: 4,
  });
  assert.equal(game.status, 'playing');
  assert.deepEqual(itemIds(game.storage), ['e-1', 'f-1', 'last']);
  assert.equal(game.orders[0].collected, 2);

  const losingGame = newGame([a, b, c, d], [
    tray('unmatched', [
      [food('e-1', e), food('e-2', e), food('e-3', e)],
      [food('e-4', e), food('e-5', e), food('e-6', e)],
    ]),
  ]);
  for (const number of [1, 2, 3, 4]) perform(losingGame, `e-${number}`);
  assert.equal(losingGame.status, 'playing');
  const overflow = perform(losingGame, 'e-5');

  assert.equal(losingGame.status, 'lost');
  assert.equal(losingGame.storage.length, 5);
  assert.equal(overflow.before.storage.length, 4);
  assert.deepEqual(overflow.events.find(event => event.kind === 'transfer').to, { kind: 'storage', slot: 4 });
  assert.equal(selectFood(losingGame, 'e-6', true), null);
  assert.deepEqual(itemIds(activeLayer(losingGame.trays[0])), [null, null, 'e-6']);
  const elapsed = losingGame.elapsedMs;
  advanceTime(losingGame, 500);
  assert.equal(losingGame.elapsedMs, elapsed);
});

test('immediate distinct taps are accepted while duplicate and hidden items stay unavailable', () => {
  const game = newGame([a], [tray('upper', [[food('one', a), food('two', a), food('three', a)]])]);
  assert.equal(selectFood(game, 'one', false), null);
  assert.equal(selectFood(game, 'not-here', true), null);
  assert.deepEqual(itemIds(activeLayer(game.trays[0])), ['one', 'two', 'three']);

  const first = perform(game, 'one');
  assert.equal(selectFood(game, 'one', true), null);
  assert.equal(game.orders[0].collected, 1);
  assert.deepEqual(itemIds(activeLayer(game.trays[0])), [null, 'two', 'three']);

  const second = perform(game, 'two');
  const third = perform(game, 'three');
  assert.equal(game.elapsedMs, 0);
  assert.deepEqual([first, second, third].map(action => action.before.orders[0].collected), [0, 1, 2]);
  assert.deepEqual([first, second, third].map(action =>
    action.events.find(event => event.kind === 'transfer').presentation.orders[0].collected
  ), [1, 2, 3]);
  assert.equal(game.status, 'won');
  assert.equal(game.completedOrders, 1);
  assert.ok(game.orders.every(order => order === null));
  assert.equal(allFood(game.trays).length, 0);
  assert.equal(game.storage.length, 0);
});

test('rapid taps use the new layer and the order activated by the previous tap', () => {
  const game = newGame([a, b, c, d, e], [
    tray('upper', [
      [food('a-1', a), food('a-2', a), food('a-3', a)],
      [food('e-2', e), food('e-3', e), null],
    ]),
    tray('reserve', [[food('e-1', e), null, null]]),
  ]);
  const stored = perform(game, 'e-1');
  perform(game, 'a-1');
  perform(game, 'a-2');
  assert.equal(selectFood(game, 'e-2', true), null);

  const completed = perform(game, 'a-3');
  const next = perform(game, 'e-2');
  assert.equal(selectFood(game, 'e-2', true), null);
  const last = perform(game, 'e-3');
  assert.equal(game.elapsedMs, 0);

  const replacement = completed.events.find(event => event.kind === 'order');
  assert.equal(replacement.completed.foodType, a);
  assert.equal(replacement.replacement.foodType, e);
  assert.equal(replacement.replacement.collected, 0);
  assert.deepEqual(itemIds(stored.events.find(event => event.kind === 'transfer').presentation.storage), ['e-1']);
  assert.deepEqual(itemIds(completed.before.storage), ['e-1']);
  assert.equal(completed.events.find(event => event.kind === 'transfer' && event.from.kind === 'storage').item.id, 'e-1');
  assert.deepEqual(next.before.storage, []);
  assert.equal(next.before.orders[0].collected, 1);
  assert.deepEqual(next.events.find(event => event.kind === 'transfer').to, { kind: 'order', slot: 0, position: 1 });
  assert.equal(last.before.orders[0].collected, 2);
  assert.equal(game.orders[0], null);
  assert.equal(game.completedOrders, 2);
});

test('independent columns move up/down by elapsed time at different frame frequencies', () => {
  const trays = directions.map((_, index) => tray(
    `column-${index}`, [[food(`item-${index}`, a), null, null]], index,
  ));
  const fastFrames = newGame([a], trays);
  const slowFrames = newGame([a], trays);
  const start = fastFrames.trays.map(itemTray => trayY(fastFrames, itemTray));
  for (const _ of Array(120)) advanceTime(fastFrames, 1000 / 120);
  for (const _ of Array(24)) advanceTime(slowFrames, 1000 / 24);

  for (const [index, direction] of directions.entries()) {
    const fastY = trayY(fastFrames, fastFrames.trays[index]);
    const slowY = trayY(slowFrames, slowFrames.trays[index]);
    near(fastY - start[index], direction * 15);
    near(slowY, fastY);
  }
  near(fastFrames.elapsedMs, 1000);
  near(slowFrames.elapsedMs, 1000);
});

test('columns keep moving after a transfer chain and pause freezes the game clock', () => {
  const game = newGame([a, d, e, f, b], [
    tray('first', [[food('a-1', a), food('a-2', a), food('a-3', a)]]),
    tray('stored', [[food('b-1', b), food('b-2', b), null]], 1),
  ]);
  for (const id of ['b-1', 'a-1', 'a-2']) perform(game, id);
  const start = trayY(game, game.trays[0]);
  const action = selectFood(game, 'a-3', true);
  assert.ok(action.events.some(event => event.kind === 'transfer' && event.from.kind === 'storage'));
  advanceTime(game, 100);
  near(trayY(game, game.trays[0]), start - 1.5);

  setPaused(game, true);
  assert.equal(game.status, 'paused');
  const pausedOffsets = game.columns.map(column => column.offset);
  advanceTime(game, 20_000);
  assert.deepEqual(game.columns.map(column => column.offset), pausedOffsets);
  assert.equal(game.elapsedMs, 100);
  assert.equal(selectFood(game, 'b-2', true), null);

  setPaused(game, false);
  assert.equal(game.status, 'playing');
  advanceTime(game, 300);
  assert.equal(game.elapsedMs, 400);
  near(trayY(game, game.trays[0]), start - 6);
  perform(game, 'b-2');
});

test('one full column cycle preserves the tray, its opened layer and remaining food', () => {
  const game = newGame([a, b], [
    tray('traveling', [
      [food('early', a), null, null],
      [food('remaining', b), null, null],
    ]),
  ]);
  perform(game, 'early');
  const traveling = game.trays[0];
  const start = trayY(game, traveling);
  const column = game.columns[0];
  const cycleTime = 1000 * column.loopHeight / column.speed;
  assert.ok(column.loopHeight > fieldHeight);
  advanceTime(game, cycleTime / 2);
  assert.notEqual(trayY(game, traveling), start);
  advanceTime(game, cycleTime / 2);

  near(trayY(game, traveling), start);
  assert.equal(game.trays[0], traveling);
  assert.equal(traveling.id, 'traveling');
  assert.equal(traveling.activeLayerIndex, 1);
  assert.deepEqual(itemIds(activeLayer(traveling)), ['remaining', null, null]);
  assert.equal(projectTrays(game, fieldHeight).filter(slot => slot.item.id === 'remaining').length, 1);
  assertBalance(game);
});

test('starting a new attempt restores orders, storage, layers, clock and column phases', () => {
  const level = fixture([a, b, c, d], [tray('reusable', [
    [food('stored', e), food('ordered', a), null],
    [food('next', b), null, null],
  ])]);
  const previous = createGame(level);
  const initialOffsets = previous.columns.map(column => column.offset);
  perform(previous, 'stored');
  perform(previous, 'ordered');
  advanceTime(previous, 5000);
  assert.equal(previous.trays[0].activeLayerIndex, 1);
  assert.equal(previous.storage.length, 1);

  const restarted = createGame(level);
  assert.equal(restarted.status, 'playing');
  assert.equal(restarted.elapsedMs, 0);
  assert.equal(restarted.completedOrders, 0);
  assert.equal(restarted.nextOrderIndex, 4);
  assert.deepEqual(restarted.orders.map(order => order.collected), [0, 0, 0, 0]);
  assert.deepEqual(restarted.storage, []);
  assert.deepEqual(restarted.columns.map(column => column.offset), initialOffsets);
  assert.equal(restarted.trays[0].activeLayerIndex, 0);
  assert.deepEqual(itemIds(activeLayer(restarted.trays[0])), ['stored', 'ordered', null]);
  assert.deepEqual(itemIds(previewLayer(restarted.trays[0])), ['next', null, null]);
  assertBalance(restarted);
});

test('a held pointer cannot select the different item that drifts into its position', () => {
  const game = newGame([a, b], [
    tray('first', [[food('first', a), null, null]], 0, 8),
    tray('following', [[food('following', b), null, null]], 0, 110),
  ], 320);
  const height = 320;
  const initial = projectTrays(game, height);
  const first = initial.find(slot => slot.item.id === 'first');
  const following = initial.find(slot => slot.item.id === 'following');
  assert.ok(first && following);
  const point = visibleCenter(first, height);
  const gesture = { ...point, itemId: 'first' };

  assert.equal(hitTest(initial, point, height)?.item.id, 'first');
  assert.equal(matchesTap(gesture, point, point, initial, height), true);
  assert.equal(matchesTap(gesture, { x: point.x + 9, y: point.y }, point, initial, height), false);
  assert.equal(hitTest(initial, { x: point.x, y: -1 }, height), null);

  advanceTime(game, 1000 * (following.y - first.y) / game.columns[0].speed);
  const later = projectTrays(game, height);
  assert.equal(hitTest(later, point, height)?.item.id, 'following');
  assert.equal(matchesTap(gesture, point, point, later, height), false);
  assert.equal(later.some(slot => slot.item.id === 'first'), false);
  assert.equal(game.orders[0].collected, 0);
});

test('larger tray targets meet at the slot boundaries and exclude the preview', () => {
  const game = newGame([a, b, c, d], [tray('visible', [
    [food('left', a), food('middle', b), food('right', c)],
    [food('preview', d), null, null],
  ])]);
  const slots = projectTrays(game, fieldHeight);
  assert.deepEqual(slots.map(slot => slot.item.id), ['left', 'middle', 'right']);
  for (const slot of slots) {
    assert.ok(slot.width >= 32 && slot.height >= 70);
    near(slot.x + slot.width / 2, trayX(0) + slotCenter(slot.slot));
    assert.equal(hitTest(slots, visibleCenter(slot, fieldHeight), fieldHeight)?.item.id, slot.item.id);
  }

  const [left, middle, right] = slots;
  near(left.x + left.width, middle.x);
  near(middle.x + middle.width, right.x);
  const onBoundary = { x: middle.x, y: middle.y + middle.height / 2 };
  assert.equal(hitTest(slots, { ...onBoundary, x: onBoundary.x - 0.1 }, fieldHeight)?.item.id, 'left');
  assert.equal(hitTest(slots, onBoundary, fieldHeight)?.item.id, 'middle');

  const previewPoint = {
    x: middle.x + middle.width / 2,
    y: trayY(game, game.trays[0]) + PREVIEW_Y + PREVIEW_HEIGHT / 2,
  };
  assert.equal(hitTest(slots, previewPoint, fieldHeight), null);
});

function waitForWitnessItem(game, id, height) {
  const stepMs = 333;
  const fullRotationMs = Math.max(...game.columns.map(column => 1000 * column.loopHeight / column.speed));
  for (let elapsed = 0; elapsed <= fullRotationMs + stepMs; elapsed += stepMs) {
    const slots = projectTrays(game, height);
    const slot = slots.find(candidate => candidate.item.id === id);
    if (slot) {
      const point = visibleCenter(slot, height);
      if (hitTest(slots, point, height)?.item.id === id) {
        const gesture = { ...point, itemId: id };
        advanceTime(game, 20);
        if (matchesTap(gesture, point, point, projectTrays(game, height), height)) return true;
      }
    }
    advanceTime(game, stepMs);
  }
  return false;
}

function findVisibleOrderMatch(game, height, prioritize) {
  const longestRotationMs = Math.max(...game.columns.map(column => 1000 * column.loopHeight / column.speed));
  const deadline = game.elapsedMs + longestRotationMs + 250;
  while (game.elapsedMs <= deadline) {
    const slots = projectTrays(game, height);
    const choices = [];
    for (const slot of slots) {
      const order = game.orders.find(order => order?.foodType === slot.item.type);
      if (!order) continue;
      const point = visibleCenter(slot, height);
      if (hitTest(slots, point, height)?.item.id === slot.item.id) choices.push({ slot, point, order });
    }
    const [choice] = choices.sort(prioritize);
    if (choice) {
      const { slot, point } = choice;
      const gesture = { ...point, itemId: slot.item.id };
      advanceTime(game, 20);
      if (matchesTap(gesture, point, point, projectTrays(game, height), height)) return slot.item.id;
    }
    advanceTime(game, 250);
  }
  return null;
}

test('level 3 can be finished with different strategies that pick only visible matching dishes', () => {
  const level = levels[2];
  const expectedOrders = 140;
  const strategies = [
    {
      name: 'finish started orders on a short field',
      height: 360,
      prioritize: (left, right) =>
        right.order.collected - left.order.collected ||
        Math.abs(left.point.y - 180) - Math.abs(right.point.y - 180),
    },
    {
      name: 'start new orders and prefer the right side',
      height: 640,
      prioritize: (left, right) =>
        left.order.collected - right.order.collected ||
        right.point.x - left.point.x ||
        left.point.y - right.point.y,
    },
  ];
  for (const { name, height, prioritize } of strategies) {
    const game = createGame(level);
    setFieldHeight(game, height);
    let followsWitness = true;
    for (let index = 0; index < 3 * expectedOrders; index += 1) {
      const id = findVisibleOrderMatch(game, height, prioritize);
      assert.ok(id, `${name} stalled after ${game.completedOrders} completed orders`);
      followsWitness &&= id === level.witness[index];
      perform(game, id);
      advanceTime(game, 280);
      assert.deepEqual(game.storage, []);
    }
    assert.equal(followsWitness, false, name);
    assert.equal(game.status, 'won', name);
    assert.equal(game.completedOrders, expectedOrders, name);
  }
});

const expectedLevels = [
  { trays: 8, foods: 6, orders: 12, minLayers: 1, maxLayers: 2 },
  { trays: 40, foods: 12, orders: 80, minLayers: 2, maxLayers: 4 },
  ...[[140, 18], [220, 24], [320, 30], [450, 35], [600, 35]]
    .map(([orders, foods]) => ({ trays: 24, foods, orders, minLayers: 2 })),
];

function assertMediumLayout(level) {
  const layers = level.trays.flatMap(tray => tray.layers.map(layer => layer.filter(Boolean)));
  const pureTriples = layers.filter(layer => layer.length === 3 && layer.every(item => item.type === layer[0].type));
  assert.ok(pureTriples.length < layers.length * 0.65, 'Too many layers fill a complete order on one tray');
  assert.ok(layers.some(layer => new Set(layer.map(item => item.type)).size > 1), 'Expected mixed dishes within a layer');

  const locations = new Map(level.trays.flatMap(tray =>
    allFood([tray]).map(item => [item.id, { type: item.type, column: tray.columnIndex }])
  ));
  for (const [index, type] of level.orders.entries()) {
    const ingredients = level.witness.slice(index * 3, index * 3 + 3).map(id => locations.get(id));
    assert.deepEqual(ingredients.map(item => item.type), [type, type, type]);
    assert.ok(new Set(ingredients.map(item => item.column)).size >= 2, `Order ${index + 1} stayed in one column`);
  }

  const height = 360;
  const game = createGame(level);
  setFieldHeight(game, height);
  const startingSlots = projectTrays(game, height);
  const visibleTrayFoods = new Map();
  for (const slot of startingSlots) {
    if (hitTest(startingSlots, visibleCenter(slot, height), height)?.item.id !== slot.item.id) continue;
    if (!visibleTrayFoods.has(slot.trayId)) visibleTrayFoods.set(slot.trayId, new Set());
    visibleTrayFoods.get(slot.trayId).add(slot.item.type);
  }
  assert.ok([...visibleTrayFoods.values()].some(types => types.size > 1), 'Expected mixed dishes on the first screen');
}

test('all seven levels are present in progression order', () => {
  assert.deepEqual(levels.map(level => level.id), [1, 2, 3, 4, 5, 6, 7]);
});

test('the full food catalogue has one distinct local WebP per type', async () => {
  const catalogue = Object.keys(foodNames);
  assert.equal(catalogue.length, 35);
  assert.deepEqual(new Set(levels.at(-1).orders), new Set(catalogue));

  const spriteFolder = new URL('../assets/food/', import.meta.url);
  const expectedFiles = catalogue.map(type => `${type}.webp`).sort();
  const files = await readdir(spriteFolder, { withFileTypes: true });
  assert.deepEqual(
    files.filter(file => file.isFile() && file.name.endsWith('.webp')).map(file => file.name).sort(),
    expectedFiles,
  );
  const digests = new Set();
  for (const name of expectedFiles) {
    const sprite = await readFile(new URL(name, spriteFolder));
    assert.ok(sprite.length > 12, `${name} is empty or truncated`);
    assert.equal(sprite.toString('ascii', 0, 4), 'RIFF', `${name} is missing its RIFF header`);
    assert.equal(sprite.toString('ascii', 8, 12), 'WEBP', `${name} is missing its WebP signature`);
    assert.equal(sprite.readUInt32LE(4) + 8, sprite.length, `${name} has an invalid RIFF length`);
    const digest = createHash('sha256').update(sprite).digest('hex');
    assert.ok(!digests.has(digest), `${name} duplicates another sprite`);
    digests.add(digest);
  }
});

for (const [index, expected] of expectedLevels.entries()) {
  test(`level ${index + 1} has the specified inventory and completes its witness through visible taps`, () => {
    const level = levels[index];
    const items = allFood(level.trays);
    const expectedItems = 3 * expected.orders;
    assert.equal(level.trays.length, expected.trays);
    assert.deepEqual(level.columns.map(column => column.direction), directions);
    assert.equal(items.length, expectedItems);
    assert.equal(new Set(items.map(item => item.id)).size, expectedItems);
    assert.equal(level.orders.length, expected.orders);
    assert.equal(new Set(level.orders).size, expected.foods);
    assert.equal(level.witness.length, expectedItems);
    assert.equal(new Set(level.witness).size, expectedItems);
    if (index >= 2) assertMediumLayout(level);

    const types = new Set([...items.map(item => item.type), ...level.orders]);
    for (const type of types) {
      assert.ok(Object.hasOwn(foodNames, type), `Unknown food type ${type}`);
      assert.equal(items.filter(item => item.type === type).length,
        3 * level.orders.filter(foodType => foodType === type).length);
    }
    for (const itemTray of level.trays) {
      assert.ok(itemTray.layers.length >= expected.minLayers);
      if (expected.maxLayers !== undefined) assert.ok(itemTray.layers.length <= expected.maxLayers);
      assert.ok(itemTray.layers.every(layer => layer.length === 3));
    }

    const height = 640;
    const game = createGame(level);
    setFieldHeight(game, height);
    const startingSlots = projectTrays(game, height);
    assert.ok(startingSlots.some(slot =>
      game.orders.some(order => order?.foodType === slot.item.type) &&
      hitTest(startingSlots, visibleCenter(slot, height), height)?.item.id === slot.item.id
    ), 'Expected a selectable food item matching an initial order');

    for (const [actionIndex, id] of level.witness.entries()) {
      assert.ok(waitForWitnessItem(game, id, height), `Witness step ${actionIndex + 1}: ${id} did not become selectable`);
      perform(game, id);
      assert.ok(game.storage.length < 5, `Witness filled storage at step ${actionIndex + 1}`);
    }

    assert.equal(game.status, 'won');
    assert.equal(game.completedOrders, expected.orders);
    assert.equal(game.nextOrderIndex, expected.orders);
    assert.ok(game.orders.every(order => order === null));
    assert.deepEqual(game.storage, []);
    assert.deepEqual(allFood(game.trays), []);
  });
}
