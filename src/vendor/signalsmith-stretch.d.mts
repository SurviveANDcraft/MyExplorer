export interface StretchNode extends AudioWorkletNode {
  schedule(o: { output?: number; active?: boolean; input?: number; rate?: number; semitones?: number; tonalityHz?: number; formantSemitones?: number; formantCompensation?: boolean; formantBaseHz?: number }): Promise<unknown>;
  start(when?: number): Promise<unknown>;
  stop(when?: number): Promise<unknown>;
  latency(): Promise<number>;
  configure(o: { blockMs?: number | null; intervalMs?: number; splitComputation?: boolean; preset?: 'default' | 'cheaper' }): Promise<unknown>;
}
declare const SignalsmithStretch: (ctx: BaseAudioContext, options?: AudioWorkletNodeOptions) => Promise<StretchNode>;
export default SignalsmithStretch;
