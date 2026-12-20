/*
    OB-8 Native -- WebAssembly engine.

    A JUCE-free port of OB8Processor (Source/PluginProcessor.cpp). The voice,
    filter, envelope, LFO and post-FX code is NOT reimplemented here: this file
    includes the same headers from Source/DSP/ that the native plug-in uses, so
    the two builds share one DSP implementation. Only the parts that depended
    on JUCE are replaced:

      * APVTS                    -> a flat float array indexed by ParamIndex
                                    (generated from Source/Parameters.cpp)
      * juce::dsp::Oversampling  -> HalfbandDecimator below (4x, two stages)
      * MIDI buffer              -> direct note / controller entry points

    Parameter smoothing, MacroBridge and patch management live on the
    JavaScript side (web/src/).
*/

#include "DSP/Voice.h"
#include "DSP/LFO.h"
#include "DSP/Delay.h"
#include "DSP/Reverb.h"
#include "DSP/Granular.h"
#include "DSP/ToTape9.h"

#include "gen/params_gen.h"

#include <array>
#include <climits>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <new>
#include <vector>

#define OB8_EXPORT(name) __attribute__ ((export_name (#name))) name

/*  The engine is built with -fno-exceptions. Distro builds of libc++ for
    wasm32 ship an operator new that throws std::bad_alloc, which pulls in
    exception-runtime symbols that are not there to link against. Replacing
    the global allocation functions keeps that object file out of the link;
    allocation only happens in ob8_init, and failure there is fatal anyway. */
void* operator new (std::size_t size)
{
    if (void* p = std::malloc (size != 0 ? size : 1)) return p;
    std::abort();
}
void* operator new[] (std::size_t size)                  { return operator new (size); }
void  operator delete (void* p) noexcept                 { std::free (p); }
void  operator delete[] (void* p) noexcept               { std::free (p); }
void  operator delete (void* p, std::size_t) noexcept    { std::free (p); }
void  operator delete[] (void* p, std::size_t) noexcept  { std::free (p); }

namespace ob8web {

using ob8::dsp::Voice;

/*
    2:1 decimator with a Kaiser-windowed half-band FIR. Every other tap of a
    half-band filter is zero (except the centre), so each output costs
    (numTaps + 1) / 4 multiplies.
*/
class HalfbandDecimator
{
public:
    /*  transition: width of the transition band as a fraction of the INPUT
        sample rate, centred on input-rate / 4. */
    void design (double transition, double attenuationDb)
    {
        int n = static_cast<int> (std::ceil ((attenuationDb - 8.0) / (2.285 * 2.0 * M_PI * transition))) + 1;
        while (n % 4 != 3) ++n;                      // half-band length: 4k + 3
        numTaps = n;
        centre  = (n - 1) / 2;

        const double beta = 0.1102 * (attenuationDb - 8.7);
        const double i0b  = besselI0 (beta);

        taps.assign (static_cast<size_t> ((centre + 1) / 2), 0.0);
        for (size_t k = 0; k < taps.size(); ++k)
        {
            const double m = 2.0 * static_cast<double> (k) + 1.0;   // odd offset from centre
            const double r = m / static_cast<double> (centre + 1);
            const double w = besselI0 (beta * std::sqrt (std::max (0.0, 1.0 - r * r))) / i0b;
            taps[k] = std::sin (M_PI * m / 2.0) / (M_PI * m) * w;
        }

        history.assign (static_cast<size_t> (2 * numTaps), 0.0);
        writePos = 0;
    }

    void reset() noexcept
    {
        std::fill (history.begin(), history.end(), 0.0);
        writePos = 0;
    }

    /*  Consumes 2 * numOut samples from `in`, writes numOut samples to `out`.
        In-place operation (out == in) is safe. */
    void process (const float* in, float* out, int numOut) noexcept
    {
        for (int i = 0; i < numOut; ++i)
        {
            push (in[2 * i]);
            push (in[2 * i + 1]);

            // The history is mirrored so `x` always sees numTaps contiguous
            // samples, oldest first.
            const double* x = history.data() + writePos;
            double acc = 0.5 * x[centre];
            for (size_t k = 0; k < taps.size(); ++k)
            {
                const int m = 2 * static_cast<int> (k) + 1;
                acc += taps[k] * (x[centre - m] + x[centre + m]);
            }
            out[i] = static_cast<float> (acc);
        }
    }

private:
    inline void push (double v) noexcept
    {
        history[static_cast<size_t> (writePos)]           = v;
        history[static_cast<size_t> (writePos + numTaps)] = v;
        if (++writePos == numTaps) writePos = 0;
    }

    static double besselI0 (double x) noexcept
    {
        double sum = 1.0, term = 1.0;
        for (int k = 1; k < 40; ++k)
        {
            term *= (x / (2.0 * k)) * (x / (2.0 * k));
            sum  += term;
        }
        return sum;
    }

    std::vector<double> taps;      // non-zero taps at odd offsets from the centre
    std::vector<double> history;   // 2 * numTaps, mirrored ring buffer
    int numTaps  = 0;
    int centre   = 0;
    int writePos = 0;
};

class Engine
{
public:
    static constexpr int kNumVoices   = 8;      // the OB-8 has 8
    static constexpr int kOversample  = 4;      // matches native oversampleFactor = 2 (2^2)
    static constexpr int kMaxBlock    = 512;    // host-rate frames per process() call

    Engine()
    {
        for (int i = 0; i < kNumParams; ++i) params[i] = kParamDefaults[i];
    }

    void prepare (double sampleRate)
    {
        const double internalSr = sampleRate * kOversample;

        uint32_t seed = 0xA5A5A5A5u;
        for (auto& v : voices)
        {
            v.prepare (internalSr, seed);
            v.reset();
            seed = seed * 1664525u + 1013904223u;
        }

        // The native processor prepares the LFO at the host rate but ticks it
        // once per OVERSAMPLED sample, so the LFO really runs at 4x the rate
        // shown on the panel. The factory presets were voiced against that
        // behaviour, so it is reproduced here rather than corrected.
        lfo.prepare (sampleRate);

        delay.prepare    (sampleRate, 2.5);
        reverb.prepare   (sampleRate);
        granular.prepare (sampleRate, 4.0);
        tape.prepare     (sampleRate);
        tapeWasEnabled = false;

        // 4x -> 2x: the audio band is far below the fold-over point, so a
        // short filter is enough. 2x -> 1x does the steep work.
        decimA.design (0.25, 100.0);
        decimB.design (0.05, 90.0);

        mixBuffer.assign (static_cast<size_t> (kMaxBlock * kOversample), 0.0f);
        lfoBuffer.assign (static_cast<size_t> (kMaxBlock * kOversample), 0.0f);

        currentBendSemis = 0.0;
        prepared = true;
    }

    void setParam (int index, float value) noexcept
    {
        if (index >= 0 && index < kNumParams) params[index] = value;
    }

    // ---- MIDI-style entry points (mirrors OB8Processor::handleMidiEvent) ----
    void midiNoteOn (int note, float velocity)
    {
        if (note < 0 || note > 127) return;
        if (velocity <= 0.0f) { midiNoteOff (note); return; }
        sustained[note] = false;
        noteOn (note, velocity);
    }

    void midiNoteOff (int note)
    {
        if (note < 0 || note > 127) return;
        if (sustainPedalDown || holdOn())
            sustained[note] = true;
        else
            noteOff (note);
    }

    void midiAllNotesOff()
    {
        for (auto& v : voices) v.stopNote();
        sustained.fill (false);
    }

    /*  Hard stop: unlike all-notes-off this also silences infinite-release
        voices and the FX tails. Used by the panel's PANIC button. */
    void panic()
    {
        for (auto& v : voices) v.killNote();
        sustained.fill (false);
        sustainPedalDown = false;
        decimA.reset();          // or their history leaks a click into the delay
        decimB.reset();
        delay.reset();
        reverb.reset();
        granular.reset();
        tape.reset();
        tapeWasEnabled = false;
    }

    void setPitchBend (float normalised) noexcept      // -1 .. +1
    {
        currentBendSemis = static_cast<double> (normalised) * params[P_bend_range];
    }

    void setModWheel (float v) noexcept { currentModWheel = std::clamp (static_cast<double> (v), 0.0, 1.0); }

    void setAftertouch (float v) noexcept { currentAfterT = std::clamp (static_cast<double> (v), 0.0, 1.0); }

    /*  CC 11 and poly aftertouch only ever raise the aftertouch value in the
        native processor (juce::jmax); same here. */
    void raiseAftertouch (float v) noexcept
    {
        currentAfterT = std::max (currentAfterT, std::clamp (static_cast<double> (v), 0.0, 1.0));
    }

    void setSustainPedal (bool down)
    {
        sustainPedalDown = down;
        if (! sustainPedalDown && ! holdOn())
            releaseSustained();
    }

    int activeVoiceCount() const noexcept
    {
        int n = 0;
        for (const auto& v : voices) if (v.isActive()) ++n;
        return n;
    }

    // ---- Audio --------------------------------------------------------------
    void process (float* outL, float* outR, int numFrames)
    {
        if (! prepared)
        {
            std::memset (outL, 0, sizeof (float) * static_cast<size_t> (numFrames));
            std::memset (outR, 0, sizeof (float) * static_cast<size_t> (numFrames));
            return;
        }

        for (int done = 0; done < numFrames; done += kMaxBlock)
            processChunk (outL + done, outR + done, std::min (kMaxBlock, numFrames - done));
    }

private:
    bool holdOn() const noexcept { return params[P_hold] > 0.5f; }

    void releaseSustained()
    {
        for (int n = 0; n < 128; ++n)
        {
            if (sustained[n])
            {
                noteOff (n);
                sustained[n] = false;
            }
        }
    }

    bool isAnyVoiceActive() const noexcept
    {
        for (const auto& v : voices) if (v.isActive()) return true;
        return false;
    }

    Voice::PerVoiceParams snapshotParams() const
    {
        using Wave  = ob8::dsp::PolyBLEPOscillator::Wave;
        using Slope = ob8::dsp::StateVariableFilter::Slope;

        Voice::PerVoiceParams p;

        p.vco1Octave      = static_cast<int> (params[P_vco1_octave]) - 2;
        p.vco2Octave      = static_cast<int> (params[P_vco2_octave]) - 2;
        p.vco1Wave        = static_cast<int> (params[P_vco1_wave]) == 0 ? Wave::Saw : Wave::Pulse;
        p.vco2Wave        = static_cast<int> (params[P_vco2_wave]) == 0 ? Wave::Saw : Wave::Pulse;
        p.pulseWidth1     = params[P_vco1_pw];
        p.pulseWidth2     = params[P_vco2_pw];
        p.vco2DetuneSemis = params[P_vco2_detune];

        p.xModAmount = params[P_xmod];
        p.sync       = params[P_sync] > 0.5f;

        p.levelVco1  = params[P_mix_vco1];
        p.levelVco2  = params[P_mix_vco2];
        p.levelNoise = params[P_mix_noise];

        p.cutoffHz    = params[P_cutoff];
        p.resonance   = params[P_resonance];
        p.envAmount   = params[P_env_amount];
        p.lfoToVcf    = params[P_lfo_to_vcf];
        p.kbdTrack    = params[P_kbd_track];
        p.filterSlope = static_cast<int> (params[P_slope]) == 0 ? Slope::TwoPole : Slope::FourPole;

        p.filtA = params[P_filt_a];
        p.filtD = params[P_filt_d];
        p.filtS = params[P_filt_s];
        p.filtR = params[P_filt_r];

        p.ampA = params[P_amp_a];
        p.ampD = params[P_amp_d];
        p.ampS = params[P_amp_s];
        p.ampR = params[P_amp_r];

        p.lfoToVco1Pitch = params[P_lfo_to_vco1];
        p.lfoToVco2Pitch = params[P_lfo_to_vco2];
        p.lfoToPwm       = params[P_lfo_to_pwm];

        p.velToVca = params[P_vel_to_vca];
        p.velToVcf = params[P_vel_to_vcf];

        p.envToVco1Semis   = params[P_env_to_vco1];
        p.envToVco2Semis   = params[P_env_to_vco2];
        p.envToPwm         = params[P_env_to_pwm];
        p.atToVcfSemis     = params[P_at_to_vcf];
        p.atToLfoDepth     = params[P_at_to_lfo];
        p.atToVca          = params[P_at_to_vca];
        p.mwToVcfSemis     = params[P_mw_to_vcf];
        p.mwToLfoDepth     = params[P_mw_to_lfo];
        p.mwToVibratoSemis = params[P_mw_to_vibrato];

        p.aftertouch = currentAfterT;
        p.modWheel   = currentModWheel;

        p.pitchBendSemis = currentBendSemis + params[P_master_tune] * 0.01;

        p.driftDepth    = params[P_drift_depth];
        p.glideTime     = params[P_glide];
        p.ampReleaseInf = params[P_amp_release_inf] > 0.5f;

        return p;
    }

    /*  Voice stealing policy (same three passes as the native processor):
          1) a free voice, 2) the oldest releasing voice, 3) the oldest voice. */
    int findFreeOrSteal (int firstIdx, int lastIdx) const noexcept
    {
        for (int i = firstIdx; i <= lastIdx; ++i)
            if (! voices[static_cast<size_t> (i)].isActive()) return i;

        int oldestRel = INT_MAX, relIdx = -1;
        for (int i = firstIdx; i <= lastIdx; ++i)
        {
            const auto& v = voices[static_cast<size_t> (i)];
            if (v.isReleasing() && v.getNoteOnOrder() < oldestRel)
            {
                oldestRel = v.getNoteOnOrder();
                relIdx    = i;
            }
        }
        if (relIdx >= 0) return relIdx;

        int oldest = INT_MAX, target = firstIdx;
        for (int i = firstIdx; i <= lastIdx; ++i)
        {
            const auto& v = voices[static_cast<size_t> (i)];
            if (v.getNoteOnOrder() < oldest)
            {
                oldest = v.getNoteOnOrder();
                target = i;
            }
        }
        return target;
    }

    void noteOn (int midiNote, float velocity)
    {
        const int  mode    = static_cast<int> (params[P_poly_mode]);
        const bool wasIdle = ! isAnyVoiceActive();
        const auto p       = snapshotParams();
        ++noteOnCounter;

        if (wasIdle && params[P_lfo_key_sync] > 0.5f)
            lfo.reset();

        if (mode == 1)        // Unison: all 8 voices on the same note
        {
            const double detune = params[P_unison_detune];
            for (size_t i = 0; i < voices.size(); ++i)
            {
                const double n = static_cast<double> (i) - (voices.size() - 1) * 0.5;
                auto pp = p;
                pp.persistentDetuneSemis = n * detune;
                voices[i].startNote (midiNote, velocity, noteOnCounter, pp);
            }
            return;
        }

        if (mode == 2)        // Split: lower notes on voices 0..3, upper on 4..7
        {
            const int splitPt = static_cast<int> (params[P_split_point]);
            auto pp = p;
            const bool upper = midiNote >= splitPt;
            if (upper)
            {
                pp.splitOctaveOffset = static_cast<int> (params[P_split_octave]) - 2;
                pp.splitDetuneSemis  = params[P_split_detune];
            }
            const int target = upper ? findFreeOrSteal (4, 7) : findFreeOrSteal (0, 3);
            voices[static_cast<size_t> (target)].startNote (midiNote, velocity, noteOnCounter, pp);
            return;
        }

        if (mode == 3)        // Double: two detuned layers per note
        {
            const double det = params[P_double_detune];
            const int a = findFreeOrSteal (0, 3);
            const int b = findFreeOrSteal (4, 7);
            auto pa = p;
            auto pb = p;
            pa.persistentDetuneSemis = -det * 0.5;
            pb.persistentDetuneSemis = +det * 0.5;
            voices[static_cast<size_t> (a)].startNote (midiNote, velocity, noteOnCounter, pa);
            voices[static_cast<size_t> (b)].startNote (midiNote, velocity, noteOnCounter, pb);
            return;
        }

        if (mode == 4)        // Mono
        {
            voices[0].startNote (midiNote, velocity, noteOnCounter, p);
            return;
        }

        const int target = findFreeOrSteal (0, kNumVoices - 1);
        voices[static_cast<size_t> (target)].startNote (midiNote, velocity, noteOnCounter, p);
    }

    void noteOff (int midiNote)
    {
        // Every mode releases all matching voices. (The native processor only
        // checks voice 0 in Mono, which strands notes that were started in
        // another mode and are still held when the mode switches to Mono.)
        for (auto& v : voices)
            if (v.getMidiNote() == midiNote) v.stopNote();
    }

    void processChunk (float* L, float* R, int n)
    {
        lfo.setShape (static_cast<ob8::dsp::LFO::Shape> (
            std::clamp (static_cast<int> (params[P_lfo_shape]), 0, 4)));
        lfo.setRate (params[P_lfo_rate]);

        // Hold toggled off (and pedal up): release everything it was latching.
        if (! holdOn() && ! sustainPedalDown)
            releaseSustained();

        const int osSamples = n * kOversample;

        for (int i = 0; i < osSamples; ++i)
            lfoBuffer[static_cast<size_t> (i)] = static_cast<float> (lfo.processSample());

        float* mix = mixBuffer.data();
        std::memset (mix, 0, sizeof (float) * static_cast<size_t> (osSamples));

        const auto p = snapshotParams();
        for (auto& v : voices)
            if (v.isActive())
                v.renderAdd (mix, osSamples, p, lfoBuffer.data());

        const float gain = std::pow (10.0f, params[P_master_gain] / 20.0f);
        for (int i = 0; i < osSamples; ++i) mix[i] *= gain;

        // Decimate 4x -> 2x -> 1x. The voice bus is mono, so one pass feeds
        // both output channels.
        decimA.process (mix, mix, n * 2);
        decimB.process (mix, mix, n);

        // ---- Post FX at host rate: delay -> reverb -> granular --------------
        delay.setTimeLSeconds  (params[P_delay_time_l]);
        delay.setTimeRSeconds  (params[P_delay_time_r]);
        delay.setFeedback      (params[P_delay_feedback]);
        delay.setCrossFeedback (params[P_delay_cross]);
        delay.setDamping       (params[P_delay_damping]);
        const double delayMix = params[P_delay_mix];

        reverb.setSize            (params[P_reverb_size]);
        reverb.setDecay           (params[P_reverb_decay]);
        reverb.setDamping         (params[P_reverb_damping]);
        reverb.setPreDelaySeconds (params[P_reverb_predelay]);
        reverb.setModulationDepth (params[P_reverb_modulation]);
        reverb.setWidth           (params[P_reverb_width]);
        const double reverbMix = params[P_reverb_mix];

        granular.setGrainMs    (params[P_granular_size]);
        granular.setDensityHz  (params[P_granular_density]);
        granular.setScatter    (params[P_granular_scatter]);
        granular.setPitchSemis (params[P_granular_pitch]);
        granular.setSpread     (params[P_granular_spread]);
        granular.setFeedback   (params[P_granular_feedback]);
        const double granMix = params[P_granular_mix];

        const bool tapeOn = params[P_tape_enable] > 0.5f;
        if (tapeOn && ! tapeWasEnabled)
            tape.reset();
        tapeWasEnabled = tapeOn;
        if (tapeOn)
        {
            tape.setParameters (params[P_tape_input],
                                params[P_tape_tilt],
                                params[P_tape_shape],
                                params[P_tape_flutter],
                                params[P_tape_flut_speed],
                                params[P_tape_bias],
                                params[P_tape_head_bump],
                                params[P_tape_head_freq],
                                params[P_tape_output]);
        }

        for (int i = 0; i < n; ++i)
        {
            // WebAssembly has no flush-to-zero mode (the native build relies
            // on juce::ScopedNoDenormals), so the feedback paths would crawl
            // once their tails decay into denormals. A sign-alternating bias
            // ~ -360 dBFS keeps them out of that range and is inaudible.
            antiDenormal = -antiDenormal;
            const double dry = static_cast<double> (mix[i]) + antiDenormal;

            double dlyL = 0.0, dlyR = 0.0;
            delay.processSample (dry, dry, dlyL, dlyR);
            const double afterDelayL = dry + delayMix * dlyL;
            const double afterDelayR = dry + delayMix * dlyR;

            double rvbL = 0.0, rvbR = 0.0;
            reverb.processSample (afterDelayL, afterDelayR, rvbL, rvbR);
            const double afterRevL = afterDelayL + reverbMix * rvbL;
            const double afterRevR = afterDelayR + reverbMix * rvbR;

            double grL = 0.0, grR = 0.0;
            granular.processSample (afterRevL, afterRevR, grL, grR);

            double outL = afterRevL + granMix * grL;
            double outR = afterRevR + granMix * grR;
            if (tapeOn) tape.processSample (outL, outR);

            L[i] = static_cast<float> (outL);
            R[i] = static_cast<float> (outR);
        }
    }

    float params[kNumParams];

    std::array<Voice, kNumVoices> voices;
    int noteOnCounter = 0;

    ob8::dsp::LFO lfo;

    double currentBendSemis = 0.0;
    double currentModWheel  = 0.0;
    double currentAfterT    = 0.0;
    bool   sustainPedalDown = false;
    std::array<bool, 128> sustained {};

    HalfbandDecimator decimA, decimB;

    ob8::dsp::StereoDelay   delay;
    ob8::dsp::FDNReverb     reverb;
    ob8::dsp::GranularDelay granular;
    ob8::dsp::ToTape9       tape;
    bool                    tapeWasEnabled = false;

    std::vector<float> mixBuffer;
    std::vector<float> lfoBuffer;

    double antiDenormal = 1.0e-18;
    bool   prepared     = false;
};

Engine& engine()
{
    static Engine instance;
    return instance;
}

float gOutL[Engine::kMaxBlock];
float gOutR[Engine::kMaxBlock];

} // namespace ob8web

// ---- C ABI exported to JavaScript -------------------------------------------
using ob8web::engine;

extern "C" {

void   OB8_EXPORT (ob8_init) (double sampleRate)          { engine().prepare (sampleRate); }
int    OB8_EXPORT (ob8_num_params) ()                     { return ob8web::kNumParams; }
void   OB8_EXPORT (ob8_set_param) (int index, float v)    { engine().setParam (index, v); }

void   OB8_EXPORT (ob8_note_on) (int note, float vel)     { engine().midiNoteOn (note, vel); }
void   OB8_EXPORT (ob8_note_off) (int note)               { engine().midiNoteOff (note); }
void   OB8_EXPORT (ob8_all_notes_off) ()                  { engine().midiAllNotesOff(); }
void   OB8_EXPORT (ob8_panic) ()                          { engine().panic(); }

void   OB8_EXPORT (ob8_pitch_bend) (float normalised)     { engine().setPitchBend (normalised); }
void   OB8_EXPORT (ob8_mod_wheel) (float v)               { engine().setModWheel (v); }
void   OB8_EXPORT (ob8_aftertouch) (float v)              { engine().setAftertouch (v); }
void   OB8_EXPORT (ob8_raise_aftertouch) (float v)        { engine().raiseAftertouch (v); }
void   OB8_EXPORT (ob8_sustain) (int down)                { engine().setSustainPedal (down != 0); }

int    OB8_EXPORT (ob8_active_voices) ()                  { return engine().activeVoiceCount(); }

int    OB8_EXPORT (ob8_max_block) ()                      { return ob8web::Engine::kMaxBlock; }
float* OB8_EXPORT (ob8_out_l) ()                          { return ob8web::gOutL; }
float* OB8_EXPORT (ob8_out_r) ()                          { return ob8web::gOutR; }

/*  Renders numFrames (<= ob8_max_block) stereo frames into the buffers
    returned by ob8_out_l / ob8_out_r. */
void OB8_EXPORT (ob8_process) (int numFrames)
{
    numFrames = std::clamp (numFrames, 0, ob8web::Engine::kMaxBlock);
    engine().process (ob8web::gOutL, ob8web::gOutR, numFrames);
}

} // extern "C"
