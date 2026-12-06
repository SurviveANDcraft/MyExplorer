// C shim over Signalsmith Stretch (MIT, vendored in ./signalsmith) for music::shift.
// Interleaved float buffers in and out; the planar copies live in the handle.
#include "signalsmith/signalsmith-stretch.h"
#include <vector>

struct MxStretch {
	signalsmith::stretch::SignalsmithStretch<float> s;
	int ch = 1;
	std::vector<std::vector<float>> in, out;

	void deinterleave(const float *x, int n) {
		for (int c = 0; c < ch; ++c) {
			auto &v = in[c];
			v.resize(n);
			for (int i = 0; i < n; ++i) v[i] = x[i * ch + c];
		}
	}
	void interleave(float *y, int n) {
		for (int c = 0; c < ch; ++c) {
			auto &v = out[c];
			for (int i = 0; i < n; ++i) y[i * ch + c] = v[i];
		}
	}
	void sizeOut(int n) {
		for (auto &v : out) v.resize(n);
	}
};

extern "C" {

MxStretch *mx_stretch_new(int channels, float rate) {
	auto *h = new MxStretch();
	h->ch = channels;
	h->in.resize(channels);
	h->out.resize(channels);
	h->s.presetDefault(channels, rate);
	return h;
}

void mx_stretch_free(MxStretch *h) { delete h; }

void mx_stretch_semitones(MxStretch *h, float semitones, float tonality_limit) {
	h->s.setTransposeSemitones(semitones, tonality_limit);
}

int mx_stretch_input_latency(MxStretch *h) { return h->s.inputLatency(); }
int mx_stretch_output_latency(MxStretch *h) { return h->s.outputLatency(); }

void mx_stretch_seek(MxStretch *h, const float *x, int n) {
	h->deinterleave(x, n);
	h->s.seek(h->in, n, 1.0);
}

void mx_stretch_process(MxStretch *h, const float *x, float *y, int n) {
	h->deinterleave(x, n);
	h->sizeOut(n);
	h->s.process(h->in, n, h->out, n);
	h->interleave(y, n);
}

void mx_stretch_flush(MxStretch *h, float *y, int n) {
	h->sizeOut(n);
	h->s.flush(h->out, n);
	h->interleave(y, n);
}

}
