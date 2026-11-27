import assert from "node:assert";
import Transposer from "../shared/transposer.js";

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures++;
    console.error(`  FAIL ${name}\n       ${err.message}`);
  }
}

console.log("transposer");

check("accepts only whole semitone shifts within the supported range", () => {
  assert.strictEqual(Transposer.isValidSemitones(-4), true);
  assert.strictEqual(Transposer.isValidSemitones(4), true);
  assert.strictEqual(Transposer.isValidSemitones(-5), false);
  assert.strictEqual(Transposer.isValidSemitones(1.5), false);
});

check("maps semitones to equal-tempered frequency ratios", () => {
  assert.strictEqual(Transposer.semitonesToRatio(0), 1);
  assert.ok(Math.abs(Transposer.semitonesToRatio(4) - Math.pow(2, 1 / 3)) < 1e-12);
  assert.ok(Math.abs(Transposer.semitonesToRatio(-4) - Math.pow(2, -1 / 3)) < 1e-12);
});

check("zero semitones is a transparent pass-through", () => {
  const shifter = new Transposer.PitchShifter(48000);
  const input = Float32Array.from([0.2, -0.5, 0.75, -1]);
  const left = new Float32Array(input.length);
  const right = new Float32Array(input.length);
  shifter.process(input, input, left, right);
  assert.deepStrictEqual(left, input);
  assert.deepStrictEqual(right, input);
});

check("raises a 440 Hz tone by four semitones without changing its duration", () => {
  const sampleRate = 48000;
  const shifter = new Transposer.PitchShifter(sampleRate);
  shifter.setSemitones(4);
  const input = new Float32Array(128);
  const left = new Float32Array(128);
  const right = new Float32Array(128);
  let positiveCrossings = 0;
  let previous = 0;
  const firstSample = sampleRate;
  const lastSample = sampleRate * 2;

  for (let start = 0; start < lastSample; start += input.length) {
    const count = Math.min(input.length, lastSample - start);
    for (let i = 0; i < count; i++) {
      const sample = start + i;
      input[i] = Math.sin((2 * Math.PI * 440 * sample) / sampleRate);
    }
    shifter.process(input.subarray(0, count), input.subarray(0, count), left.subarray(0, count), right.subarray(0, count));
    for (let i = 0; i < count; i++) {
      const sample = start + i;
      if (sample >= firstSample && left[i] >= 0 && previous < 0) positiveCrossings++;
      previous = left[i];
    }
  }

  const estimatedFrequency = positiveCrossings;
  assert.ok(
    Math.abs(estimatedFrequency - 440 * Math.pow(2, 4 / 12)) < 4,
    `expected about 554 Hz, got ${estimatedFrequency} Hz`
  );
});

check("lowers a 440 Hz tone by four semitones", () => {
  const sampleRate = 48000;
  const shifter = new Transposer.PitchShifter(sampleRate);
  shifter.setSemitones(-4);
  const input = new Float32Array(128);
  const left = new Float32Array(128);
  const right = new Float32Array(128);
  let positiveCrossings = 0;
  let previous = 0;
  const firstSample = sampleRate;
  const lastSample = sampleRate * 2;

  for (let start = 0; start < lastSample; start += input.length) {
    const count = Math.min(input.length, lastSample - start);
    for (let i = 0; i < count; i++) {
      const sample = start + i;
      input[i] = Math.sin((2 * Math.PI * 440 * sample) / sampleRate);
    }
    shifter.process(input.subarray(0, count), input.subarray(0, count), left.subarray(0, count), right.subarray(0, count));
    for (let i = 0; i < count; i++) {
      const sample = start + i;
      if (sample >= firstSample && left[i] >= 0 && previous < 0) positiveCrossings++;
      previous = left[i];
    }
  }

  assert.ok(
    Math.abs(positiveCrossings - 440 * Math.pow(2, -4 / 12)) < 4,
    `expected about 349 Hz, got ${positiveCrossings} Hz`
  );
});

if (failures > 0) {
  console.error(`${failures} failing`);
  process.exit(1);
}
console.log("all transposer tests passed");
