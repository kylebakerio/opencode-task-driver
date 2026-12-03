// 0.4.2's six options, all off: focus is then 0.4.1's exactly (test/v42-compat.test.js). The 0.4.1 suites (v41-plugin)
// pin 0.4.1 behaviour, so they run with these.
// 0.4.2.1's two options off: focus is then 0.4.2's exactly (test/v421-compat.test.js). Every older suite runs with them off
// too (they are part of V42_OFF), and the 0.4.2 suites (v42-core's adapter-free checks, v42-plugin) pin 0.4.2 with V421_OFF.
// 0.4.2-3's finalReport off: focus is then 0.4.2-2's exactly (test/v422-compat.test.js). It is part of V421_OFF (so of every
// older OFF set), and the 0.4.2.1 / 0.4.2-1 / 0.4.2-2 suites (v421-plugin) pin 0.4.2-2 with V422_OFF.
// 0.4.3-1's choiceGate off: focus is then 0.4.2-3's exactly (test/v431-compat.test.js). It is part of V422_OFF (so of every
// older OFF set), and the 0.4.2-3 suite (v422-plugin) pins 0.4.2-3 with V431_OFF.
// 0.4.3-2's choiceOneTask off: focus is then 0.4.3-1's exactly (test/v432-compat.test.js); part of V431_OFF (so of every older set)
export const V432_OFF = Object.freeze({ choiceOneTask: false });
export const V431_OFF = Object.freeze({ choiceGate: false, singleTodoFirst: false, singleTodoEndCheck: false, ...V432_OFF });   // + the single path's two options
export const V422_OFF = Object.freeze({ finalReport: false, ...V431_OFF });
export const V421_OFF = Object.freeze({ taskWording: false, fileFirst: false, ...V422_OFF });
export const V42_OFF = Object.freeze({ doneNotes: false, notesAnyTask: false, startGate: false, leanTools: false, interactiveAnswers: false, typedFirstMessage: false, ...V421_OFF });
// The four 0.4.0 (v4) focus options, 0.4.1's plannerNotes and 0.4.2's six, all off: focus is then 0.3.2's exactly
// (test/v4-compat.test.js). The 0.3.x suites (focus-plugin, focus31-plugin, focus32-plugin, compat's focus check) pin
// 0.3.x behaviour, so they run with these.
export const V4_OFF = Object.freeze({ implicitTasks: false, compactionAnchor: false, stepLists: false, requestWords: false, plannerNotes: false, ...V42_OFF });
// 0.4.1's plannerNotes and 0.4.2's options off: focus is then 0.4.0's exactly (test/v41-compat.test.js). The 0.4.0 suites
// (v4-core's adapter-free checks need nothing; v4-plugin) pin 0.4.0 behaviour, so they run with this.
export const V41_OFF = Object.freeze({ plannerNotes: false, ...V42_OFF });
