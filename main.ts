// Entrypoint for the Pump.fun 6h Paper Sprint entry.
//
// The vendored shim (vendor/makefun-bot.ts, copied byte-for-byte from the
// kit SDK) owns the agent-fun/replay/v2 wire protocol: it reads the hello
// message, then one batch of chain events per slot, and writes back one
// reply of orders per batch. This file only wires that shim to the strategy
// in strategy.ts, which decides the orders for each batch.
//
// Determinism: the strategy reads no clock, no environment and no random
// source, so the two grading executions produce identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();

await runBot({
  onHello(state) {
    // Diagnostics go to stderr only; stdout carries protocol replies.
    console.error(
      `hello: capital=${state.hello.capital.lamports} lamports, ` +
        `max_positions=${state.hello.caps.max_open_positions}, ` +
        `latency_slots=${state.hello.latency_slots}`,
    );
  },
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
  onDone(state, done) {
    console.error(
      `done: reason=${done.reason}, final_cash=${state.cash} lamports, ` +
        `open_positions=${state.positions.size}`,
    );
  },
});
