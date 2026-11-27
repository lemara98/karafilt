// Real-time, tempo-preserving pitch shift for the audio worklet.
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.KarafiltTransposer = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MIN_SEMITONES = -4;
  const MAX_SEMITONES = 4;

  function isValidSemitones(value) {
    return Number.isInteger(value) && value >= MIN_SEMITONES && value <= MAX_SEMITONES;
  }

  function semitonesToRatio(semitones) {
    return Math.pow(2, semitones / 12);
  }

  class PitchShifter {
    constructor(sampleRate) {
      this.sampleRate = sampleRate;
      this.minDelay = Math.max(2, Math.round(sampleRate * 0.02));
      this.delayRange = Math.max(2, Math.round(sampleRate * 0.07));
      this.maxDelay = this.minDelay + this.delayRange;
      this.bufferLength = this.maxDelay + 2;
      this.leftBuffer = new Float32Array(this.bufferLength);
      this.rightBuffer = new Float32Array(this.bufferLength);
      this.writeIndex = 0;
      this.phase = 0;
      this.direction = 1;
      this.ratio = 1;
      this.targetRatio = 1;
      this.wet = 0;
      this.targetWet = 0;
      this.bufferSamplesWritten = 0;
      this.transitionSamples = 0;
      this.ratioStep = 0;
      this.wetStep = 0;
    }

    setSemitones(semitones) {
      if (!isValidSemitones(semitones)) return false;
      this.targetRatio = semitonesToRatio(semitones);
      this.targetWet = semitones === 0 ? 0 : 1;
      this.transitionSamples = Math.max(1, Math.round(this.sampleRate * 0.04));
      this.ratioStep = (this.targetRatio - this.ratio) / this.transitionSamples;
      this.wetStep = (this.targetWet - this.wet) / this.transitionSamples;
      return true;
    }

    read(buffer, delay) {
      let position = this.writeIndex - delay;
      if (position < 0) position += this.bufferLength;
      const index = Math.floor(position);
      const fraction = position - index;
      const next = index + 1 === this.bufferLength ? 0 : index + 1;
      return buffer[index] * (1 - fraction) + buffer[next] * fraction;
    }

    process(left, right, outputLeft, outputRight) {
      for (let i = 0; i < left.length; i++) {
        const dryLeft = left[i];
        const dryRight = right[i];
        this.leftBuffer[this.writeIndex] = dryLeft;
        this.rightBuffer[this.writeIndex] = dryRight;

        this.bufferSamplesWritten = Math.min(this.maxDelay, this.bufferSamplesWritten + 1);
        if (this.bufferSamplesWritten >= this.maxDelay && this.transitionSamples > 0) {
          this.ratio += this.ratioStep;
          this.wet += this.wetStep;
          this.transitionSamples--;
          if (this.transitionSamples === 0) {
            this.ratio = this.targetRatio;
            this.wet = this.targetWet;
          }
        }

        const direction = this.ratio >= 1 ? 1 : -1;
        if (Math.abs(this.ratio - 1) > 0.000001 && direction !== this.direction) {
          this.phase = (1 - this.phase) % 1;
          this.direction = direction;
        }

        let shiftedLeft = dryLeft;
        let shiftedRight = dryRight;
        if (this.wet > 0 && Math.abs(this.ratio - 1) > 0.000001) {
          const phaseA = this.phase;
          const phaseB = (phaseA + 0.5) % 1;
          const delayA = direction > 0
            ? this.maxDelay - phaseA * this.delayRange
            : this.minDelay + phaseA * this.delayRange;
          const delayB = direction > 0
            ? this.maxDelay - phaseB * this.delayRange
            : this.minDelay + phaseB * this.delayRange;
          const weightA = 0.5 - 0.5 * Math.cos(2 * Math.PI * phaseA);
          const weightB = 1 - weightA;
          shiftedLeft =
            this.read(this.leftBuffer, delayA) * weightA +
            this.read(this.leftBuffer, delayB) * weightB;
          shiftedRight =
            this.read(this.rightBuffer, delayA) * weightA +
            this.read(this.rightBuffer, delayB) * weightB;
          this.phase = (this.phase + Math.abs(this.ratio - 1) / this.delayRange) % 1;
        }

        outputLeft[i] = dryLeft * (1 - this.wet) + shiftedLeft * this.wet;
        outputRight[i] = dryRight * (1 - this.wet) + shiftedRight * this.wet;
        this.writeIndex++;
        if (this.writeIndex === this.bufferLength) this.writeIndex = 0;
      }
    }
  }

  return {
    MIN_SEMITONES,
    MAX_SEMITONES,
    isValidSemitones,
    semitonesToRatio,
    PitchShifter,
  };
});
