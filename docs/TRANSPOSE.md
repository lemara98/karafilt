# Audio Transposition

Karafilt can change the pitch of audio processed by **Start Filtering** without
changing playback speed.

## Using the control

In the side panel, use the **Transpose** section:

- The slider adjusts the shift from **−4 to +4 semitones**.
- The **−** button lowers the shift by one semitone; **+** raises it by one.
  The buttons are disabled at the range limits.
- **0 semitones** disables transposition.
- Positive values raise the pitch; negative values lower it. Each step is one
  semitone in equal temperament.

The setting applies to audio from the tab currently being filtered. It is saved
between sessions and can be changed while filtering is active. If filtering is
stopped, the new value takes effect the next time filtering starts.

## Implementation

Transposition runs in the `AudioWorklet` after vocal filtering. `PitchShifter`
uses two variable-delay read heads with crossfading and interpolation. Changes
are ramped in gradually to reduce clicks; at zero shift, the signal passes
through without transposition.

Setting flow:

1. `sidepanel/sidepanel.html` displays the slider and buttons.
2. `shared/controls-bindings.js` wires the controls, saves the value in local
   storage, and sends the update.
3. `service-worker.js` maintains the setting and forwards it to audio processing.
4. `offscreen.js` forwards the value to the `AudioWorklet`.
5. `worklet-processor.js` applies `shared/transposer.js` to the processed audio.

The shift-to-frequency ratio uses the formula `2^(semitones / 12)`.
Transposition affects the entire audio signal; it does not detect a song's key
or change the chords or lyrics text shown in the panel.

## Verification

Run the transposer unit tests from the repository root:

```powershell
node test/transposer.test.mjs
```

The tests cover the supported range, semitone-to-ratio conversion, pass-through
at zero shift, and frequency changes at `+4` and `−4`.

To test it manually:

1. Reload Karafilt at `chrome://extensions` and refresh the tab playing music.
2. Start **Start Filtering**.
3. Change the slider or click the buttons and check that the pitch changes.
4. Return the value to zero and check that the original pitch is restored.
