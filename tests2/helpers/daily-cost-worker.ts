// Concurrency worker: add `amount` USD to the shared daily bucket `times` times.
import { addDailyCost } from "../../src/runtime/daily-cost.js";

const amount = Number(process.argv[2] ?? "1");
const times = Math.max(1, Number(process.argv[3] ?? "1"));
for (let i = 0; i < times; i++) addDailyCost(amount);
