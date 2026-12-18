type Report = 'rifle' | 'auto' | 'tube' | 'tank' | 'heavy' | 'rocket' | 'impact' | 'blast';

// Duration, initial resonance, bass, crack, rolling tail.
const profiles: Record<Report, number[]> = {
  rifle: [0.49, 245, 0.19, 0.58, 0.14], auto: [0.66, 168, 0.31, 0.65, 0.21],
  tube: [0.58, 194, 0.43, 0.13, 0.14], tank: [1.14, 142, 0.5, 0.71, 0.38],
  heavy: [1.68, 109, 0.62, 0.82, 0.51], rocket: [1.2, 128, 0.19, 0.2, 0.51],
  impact: [1.27, 132, 0.39, 0.38, 0.42], blast: [2.38, 88, 0.61, 0.52, 0.63],
};

// Bake overlapping pressure waves and scattered returns once. Even a large blast costs one voice.
function synth(ctx: AudioContext, kind: Report) {
  const [duration, pitch, bass, crack, tail] = profiles[kind], rate = ctx.sampleRate;
  const buffer = ctx.createBuffer(1, Math.ceil(duration * rate), rate), data = buffer.getChannelData(0);
  const rocket = kind === 'rocket', rubble = kind === 'impact' || kind === 'blast';
  let phase = 0, low = 0, mid = 0, hiss = 0, grit = 0;
  for (let i = 0; i < data.length; i++) {
    const t = i / rate, u = t / duration, white = Math.random() * 2 - 1;
    low += (white - low) * (800 / rate);
    mid += (white - mid) * ((rocket ? 3200 + 9800 * u : 4500) / rate);
    hiss += (white - hiss) * Math.min(1, 26000 / rate);
    phase += 2 * Math.PI * pitch / rate * (0.39 + 0.66 * Math.exp(-t * 32) + low * 0.17);
    const body = bass * Math.sin(phase) * Math.exp(-u * (kind === 'tube' ? 10 : 15));
    const snap = crack * (white * 0.45 + hiss) * Math.exp(-t * 98);
    const roll = rocket ? (mid * 1.7 + low) * Math.sin(Math.PI * Math.sqrt(u)) ** 2
      : (low * 5 + mid * 1.6 * Math.exp(-u * 6)) * Math.exp(-u * 4.9);
    if (rubble && Math.random() < 27 / rate) grit = 0.24 * Math.random();
    grit *= 1 - 170 / rate;
    data[i] = Math.tanh(body + snap + tail * roll + grit * hiss * (1 - u)) * Math.min(1, i / 12, (1 - u) * 24);
  }
  // Softer, band-limited reflections from successive rows of buildings.
  for (const delay of [0.064, 0.123, 0.207]) {
    let echo = 0;
    for (let i = Math.round(rate * delay); i < data.length; i++) {
      echo += (data[i - Math.round(rate * delay)] - echo) * 0.24;
      data[i] += echo * (0.28 - delay) * (1 - i / data.length);
    }
  }
  return buffer;
}

export class Battlefield {
  private bank = new Map<Report, AudioBuffer>();
  private beds: GainNode[] = [];
  private last = -1;
  constructor(private ctx: AudioContext, private out: AudioNode) {
    for (const kind of Object.keys(profiles) as Report[]) this.bank.set(kind, synth(ctx, kind));
    // Independent stereo gusts and rain. Filter the noise before looping to avoid per-frame synthesis.
    for (const rain of [false, true]) {
      const b = ctx.createBuffer(2, ctx.sampleRate * 7, ctx.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const d = b.getChannelData(ch);
        let low = 0, mid = 0, drops = 0;
        for (let i = 0; i < d.length; i++) {
          const n = Math.random() * 2 - 1, a = 2 * Math.PI * i / d.length;
          low += (n - low) * 0.016; mid += (n - mid) * (rain ? 0.45 : 0.05);
          if (rain && Math.random() < 0.002) drops = Math.random();
          drops *= 0.987;
          d[i] = (mid - low) * (rain ? 0.16 + drops : 0.85 + 0.28 * Math.sin(a + ch) + 0.19 * Math.sin(3 * a));
        }
      }
      const src = ctx.createBufferSource(), gain = ctx.createGain();
      src.buffer = b; src.loop = true; gain.gain.value = 0;
      src.connect(gain).connect(out); src.start(); this.beds.push(gain);
    }
  }
  weather(wind: number, rain: number, active: boolean) {
    const t = this.ctx.currentTime;
    if (active && t - this.last < 0.2) return;
    if (!active && this.last < 0) return;
    this.last = active ? t : -1;
    this.beds[0].gain.setTargetAtTime(active ? 0.09 + wind * 0.29 : 0, t, 0.14);
    this.beds[1].gain.setTargetAtTime(active ? rain * 0.31 : 0, t, 0.14);
  }
  play(kind: Report, volume: number, pan: number, distance: number, ended: () => void) {
    const c = this.ctx, src = c.createBufferSource(), filter = c.createBiquadFilter();
    const stereo = c.createStereoPanner(), level = c.createGain();
    src.buffer = this.bank.get(kind)!;
    src.playbackRate.value = 0.93 + Math.random() * 0.15;
    filter.frequency.value = Math.min(c.sampleRate * 0.48, 550 + 17000 / (1 + (distance / 195) ** 2));
    filter.Q.value = -3; stereo.pan.value = pan; level.gain.value = volume;
    src.connect(filter).connect(stereo).connect(level).connect(this.out);
    src.onended = ended;
    src.start(c.currentTime + Math.min(0.28, distance / 1850));
  }
}
