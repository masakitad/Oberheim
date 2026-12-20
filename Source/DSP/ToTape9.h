#pragma once

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

namespace ob8::dsp {

/*
    Analog tape simulation based on Airwindows ToTape9.
    Original ToTape9 algorithm: Copyright (c) airwindows (MIT License).

    Signal flow (stereo, host sample rate):
      1. Input gain (pow(input * 2, 2); 0.5 = unity, 1.0 = +12 dB drive)
      2. Dubly encode (high-frequency companding pre-emphasis; Tilt & Shape)
      3. Stereo tape Flutter (coupled randomised sine sweep delay lines)
      4. Tape Bias (9-stage golden-ratio slew limiting + under-bias hysteresis)
      5. Tiny magnetic hysteresis
      6. TapeHack2 (slew-dependent multi-stage moving-average softening +
         11th-order degenerate Taylor-series sin() saturation + post softening)
      7. HeadBump (cubic-damped low-frequency integrator + dual bandpass biquads)
      8. Dubly decode (complementary high-frequency de-emphasis)
      9. Output trim (output * 2; 0.5 = unity)
     10. ClipOnly3 (slew-aware anti-aliased soft output clipper at ~-0.5 dB)

    Header-only and JUCE-free so both the native plug-in and the WebAssembly
    engine share one identical implementation.
*/
class ToTape9
{
public:
    static constexpr double kPi    = 3.14159265358979323846;
    static constexpr double kTwoPi = 6.28318530717958647692;
    static constexpr double kPhi   = 1.618033988749894848204586;

    void prepare (double sr)
    {
        sampleRate = (sr > 1000.0) ? sr : 44100.0;
        reset();
        updateCoefficients();
    }

    void reset() noexcept
    {
        iirEncL = iirDecL = 0.0;
        compEncL = compDecL = 1.0;
        avgEncL = avgDecL = 0.0;

        iirEncR = iirDecR = 0.0;
        compEncR = compDecR = 1.0;
        avgEncR = avgDecR = 0.0;

        dL.fill (0.0);
        dR.fill (0.0);
        sweepL = kPi;
        sweepR = kPi;
        nextmaxL = 0.5;
        nextmaxR = 0.5;
        gcount = 0;

        gslew.fill (0.0);

        hysteresisL = 0.0;
        hysteresisR = 0.0;

        headBumpL = 0.0;
        headBumpR = 0.0;
        hdbA.fill (0.0);
        hdbB.fill (0.0);

        avg32L.fill (0.0); avg32R.fill (0.0);
        avg16L.fill (0.0); avg16R.fill (0.0);
        avg8L.fill  (0.0); avg8R.fill  (0.0);
        avg4L.fill  (0.0); avg4R.fill  (0.0);
        avg2L.fill  (0.0); avg2R.fill  (0.0);

        post32L.fill (0.0); post32R.fill (0.0);
        post16L.fill (0.0); post16R.fill (0.0);
        post8L.fill  (0.0); post8R.fill  (0.0);
        post4L.fill  (0.0); post4R.fill  (0.0);
        post2L.fill  (0.0); post2R.fill  (0.0);

        lastDarkL = 0.0;
        lastDarkR = 0.0;
        avgPos = 0;

        lastSampleL = 0.0;
        lastSampleR = 0.0;
        intermediateL.fill (0.0);
        intermediateR.fill (0.0);
        slewL.fill (0.0);
        slewR.fill (0.0);
        wasPosClipL = false;
        wasNegClipL = false;
        wasPosClipR = false;
        wasNegClipR = false;

        fpdL = 0x12345678u;
        fpdR = 0x87654321u;

        updateCoefficients();
    }

    void setParameters (double input,
                        double tilt,
                        double shape,
                        double flutter,
                        double flutSpeed,
                        double bias,
                        double headBump,
                        double headFreqHz,
                        double output) noexcept
    {
        paramInput     = std::clamp (input,      0.0, 1.0);
        paramTilt      = std::clamp (tilt,       0.0, 1.0);
        paramShape     = std::clamp (shape,      0.0, 1.0);
        paramFlutter   = std::clamp (flutter,    0.0, 1.0);
        paramFlutSpeed = std::clamp (flutSpeed,  0.0, 1.0);
        paramBias      = std::clamp (bias,       0.0, 1.0);
        paramHeadBump  = std::clamp (headBump,   0.0, 1.0);
        paramHeadFreq  = std::clamp (headFreqHz, 25.0, 200.0);
        paramOutput    = std::clamp (output,     0.0, 1.0);
        updateCoefficients();
    }

    void processSample (double& ioL, double& ioR) noexcept
    {
        double inputSampleL = ioL;
        double inputSampleR = ioR;

        if (std::fabs (inputSampleL) < 1.18e-23) inputSampleL = 0.0;
        if (std::fabs (inputSampleR) < 1.18e-23) inputSampleR = 0.0;

        if (inputGain != 1.0)
        {
            inputSampleL *= inputGain;
            inputSampleR *= inputGain;
        }

        // ---- 1. Dubly encode ----
        {
            iirEncL = (iirEncL * (1.0 - iirEncFreq)) + (inputSampleL * iirEncFreq);
            double highPart = (inputSampleL - iirEncL) * 2.848;
            highPart += avgEncL;
            avgEncL = (inputSampleL - iirEncL) * 1.152;
            highPart = std::clamp (highPart, -1.0, 1.0);
            double dubly = std::fabs (highPart);
            if (dubly > 0.0)
            {
                const double adjust = std::log (1.0 + (255.0 * dubly)) / 2.40823996531;
                if (adjust > 0.0) dubly /= adjust;
                compEncL = (compEncL * (1.0 - iirEncFreq)) + (dubly * iirEncFreq);
                inputSampleL += (highPart * compEncL) * dublyAmount;
            }
        }
        {
            iirEncR = (iirEncR * (1.0 - iirEncFreq)) + (inputSampleR * iirEncFreq);
            double highPart = (inputSampleR - iirEncR) * 2.848;
            highPart += avgEncR;
            avgEncR = (inputSampleR - iirEncR) * 1.152;
            highPart = std::clamp (highPart, -1.0, 1.0);
            double dubly = std::fabs (highPart);
            if (dubly > 0.0)
            {
                const double adjust = std::log (1.0 + (255.0 * dubly)) / 2.40823996531;
                if (adjust > 0.0) dubly /= adjust;
                compEncR = (compEncR * (1.0 - iirEncFreq)) + (dubly * iirEncFreq);
                inputSampleR += (highPart * compEncR) * dublyAmount;
            }
        }

        // ---- 2. Flutter ----
        if (flutDepth > 0.0)
        {
            if (gcount < 0 || gcount > 999) gcount = 999;

            dL[static_cast<size_t> (gcount)] = inputSampleL;
            int count = gcount;
            double offset = flutDepth + (flutDepth * std::sin (sweepL));
            sweepL += nextmaxL * flutFrequency;
            if (sweepL > kTwoPi)
            {
                sweepL -= kTwoPi;
                const double flutA = 0.24 + (static_cast<double> (fpdL) / static_cast<double> (UINT32_MAX) * 0.74);
                stepPrng (fpdL);
                const double flutB = 0.24 + (static_cast<double> (fpdL) / static_cast<double> (UINT32_MAX) * 0.74);
                const double refR  = std::sin (sweepR + nextmaxR);
                nextmaxL = (std::fabs (flutA - refR) < std::fabs (flutB - refR)) ? flutA : flutB;
            }
            const double floorOffL = std::floor (offset);
            const double fracL     = offset - floorOffL;
            count += static_cast<int> (floorOffL);
            const int idxL0 = count - ((count > 999) ? 1000 : 0);
            const int idxL1 = (count + 1) - (((count + 1) > 999) ? 1000 : 0);
            inputSampleL = dL[static_cast<size_t> (idxL0)] * (1.0 - fracL)
                         + dL[static_cast<size_t> (idxL1)] * fracL;

            dR[static_cast<size_t> (gcount)] = inputSampleR;
            count = gcount;
            offset = flutDepth + (flutDepth * std::sin (sweepR));
            sweepR += nextmaxR * flutFrequency;
            if (sweepR > kTwoPi)
            {
                sweepR -= kTwoPi;
                const double flutA = 0.24 + (static_cast<double> (fpdR) / static_cast<double> (UINT32_MAX) * 0.74);
                stepPrng (fpdR);
                const double flutB = 0.24 + (static_cast<double> (fpdR) / static_cast<double> (UINT32_MAX) * 0.74);
                const double refL  = std::sin (sweepL + nextmaxL);
                nextmaxR = (std::fabs (flutA - refL) < std::fabs (flutB - refL)) ? flutA : flutB;
            }
            const double floorOffR = std::floor (offset);
            const double fracR     = offset - floorOffR;
            count += static_cast<int> (floorOffR);
            const int idxR0 = count - ((count > 999) ? 1000 : 0);
            const int idxR1 = (count + 1) - (((count + 1) > 999) ? 1000 : 0);
            inputSampleR = dR[static_cast<size_t> (idxR0)] * (1.0 - fracR)
                         + dR[static_cast<size_t> (idxR1)] * fracR;

            --gcount;
        }

        // ---- 3. Tape Bias (9-stage golden-ratio slew) ----
        if (std::fabs (biasVal) > 0.001)
        {
            for (size_t x = 0; x < gslew.size(); x += 3)
            {
                if (underBias > 0.0)
                {
                    const double refL = gslew[x] / 0.975;
                    const double stuckL = std::fabs (inputSampleL - refL) / underBias;
                    if (stuckL < 1.0)
                        inputSampleL = (inputSampleL * stuckL) + (refL * (1.0 - stuckL));

                    const double refR = gslew[x + 1] / 0.975;
                    const double stuckR = std::fabs (inputSampleR - refR) / underBias;
                    if (stuckR < 1.0)
                        inputSampleR = (inputSampleR * stuckR) + (refR * (1.0 - stuckR));
                }
                const double thresh = gslew[x + 2];
                if ((inputSampleL - gslew[x]) > thresh)       inputSampleL = gslew[x] + thresh;
                if (-(inputSampleL - gslew[x]) > thresh)      inputSampleL = gslew[x] - thresh;
                gslew[x] = inputSampleL * 0.975;

                if ((inputSampleR - gslew[x + 1]) > thresh)   inputSampleR = gslew[x + 1] + thresh;
                if (-(inputSampleR - gslew[x + 1]) > thresh)  inputSampleR = gslew[x + 1] - thresh;
                gslew[x + 1] = inputSampleR * 0.975;
            }
        }

        // ---- 4. Tiny magnetic hysteresis ----
        {
            const double envL = 1.0 - std::fabs (inputSampleL);
            const double applyL = envL * envL * 0.012;
            hysteresisL = std::clamp (hysteresisL + (inputSampleL * std::fabs (inputSampleL)),
                                      -0.011449, 0.011449) * 0.999;
            inputSampleL += hysteresisL * applyL;

            const double envR = 1.0 - std::fabs (inputSampleR);
            const double applyR = envR * envR * 0.012;
            hysteresisR = std::clamp (hysteresisR + (inputSampleR * std::fabs (inputSampleR)),
                                      -0.011449, 0.011449) * 0.999;
            inputSampleR += hysteresisR * applyR;
        }

        // ---- 5. TapeHack2 (pre-filter + Taylor sin() saturation + post-filter) ----
        double darkSampleL = inputSampleL;
        double darkSampleR = inputSampleR;
        if (avgPos > 31) avgPos = 0;

        if (slewsing > 31)
        {
            avg32L[static_cast<size_t> (avgPos)] = darkSampleL;
            avg32R[static_cast<size_t> (avgPos)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 32; ++x) { darkSampleL += avg32L[x]; darkSampleR += avg32R[x]; }
            darkSampleL /= 32.0; darkSampleR /= 32.0;
        }
        if (slewsing > 15)
        {
            avg16L[static_cast<size_t> (avgPos % 16)] = darkSampleL;
            avg16R[static_cast<size_t> (avgPos % 16)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 16; ++x) { darkSampleL += avg16L[x]; darkSampleR += avg16R[x]; }
            darkSampleL /= 16.0; darkSampleR /= 16.0;
        }
        if (slewsing > 7)
        {
            avg8L[static_cast<size_t> (avgPos % 8)] = darkSampleL;
            avg8R[static_cast<size_t> (avgPos % 8)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 8; ++x) { darkSampleL += avg8L[x]; darkSampleR += avg8R[x]; }
            darkSampleL /= 8.0; darkSampleR /= 8.0;
        }
        if (slewsing > 3)
        {
            avg4L[static_cast<size_t> (avgPos % 4)] = darkSampleL;
            avg4R[static_cast<size_t> (avgPos % 4)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 4; ++x) { darkSampleL += avg4L[x]; darkSampleR += avg4R[x]; }
            darkSampleL /= 4.0; darkSampleR /= 4.0;
        }
        if (slewsing > 1)
        {
            avg2L[static_cast<size_t> (avgPos % 2)] = darkSampleL;
            avg2R[static_cast<size_t> (avgPos % 2)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 2; ++x) { darkSampleL += avg2L[x]; darkSampleR += avg2R[x]; }
            darkSampleL /= 2.0; darkSampleR /= 2.0;
        }

        double avgSlewL = std::min (std::fabs (lastDarkL - inputSampleL) * 0.12 * overallscale, 1.0);
        avgSlewL = 1.0 - (1.0 - avgSlewL * 1.0 - avgSlewL);
        inputSampleL = (inputSampleL * (1.0 - avgSlewL)) + (darkSampleL * avgSlewL);
        lastDarkL = darkSampleL;

        double avgSlewR = std::min (std::fabs (lastDarkR - inputSampleR) * 0.12 * overallscale, 1.0);
        avgSlewR = 1.0 - (1.0 - avgSlewR * 1.0 - avgSlewR);
        inputSampleR = (inputSampleR * (1.0 - avgSlewR)) + (darkSampleR * avgSlewR);
        lastDarkR = darkSampleR;

        // Degenerate Taylor-series sin() tape saturation
        inputSampleL = tapeHackSaturate (inputSampleL);
        inputSampleR = tapeHackSaturate (inputSampleR);

        // Post-distortion matching filter
        darkSampleL = inputSampleL;
        darkSampleR = inputSampleR;
        if (slewsing > 31)
        {
            post32L[static_cast<size_t> (avgPos)] = darkSampleL;
            post32R[static_cast<size_t> (avgPos)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 32; ++x) { darkSampleL += post32L[x]; darkSampleR += post32R[x]; }
            darkSampleL /= 32.0; darkSampleR /= 32.0;
        }
        if (slewsing > 15)
        {
            post16L[static_cast<size_t> (avgPos % 16)] = darkSampleL;
            post16R[static_cast<size_t> (avgPos % 16)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 16; ++x) { darkSampleL += post16L[x]; darkSampleR += post16R[x]; }
            darkSampleL /= 16.0; darkSampleR /= 16.0;
        }
        if (slewsing > 7)
        {
            post8L[static_cast<size_t> (avgPos % 8)] = darkSampleL;
            post8R[static_cast<size_t> (avgPos % 8)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 8; ++x) { darkSampleL += post8L[x]; darkSampleR += post8R[x]; }
            darkSampleL /= 8.0; darkSampleR /= 8.0;
        }
        if (slewsing > 3)
        {
            post4L[static_cast<size_t> (avgPos % 4)] = darkSampleL;
            post4R[static_cast<size_t> (avgPos % 4)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 4; ++x) { darkSampleL += post4L[x]; darkSampleR += post4R[x]; }
            darkSampleL /= 4.0; darkSampleR /= 4.0;
        }
        if (slewsing > 1)
        {
            post2L[static_cast<size_t> (avgPos % 2)] = darkSampleL;
            post2R[static_cast<size_t> (avgPos % 2)] = darkSampleR;
            darkSampleL = darkSampleR = 0.0;
            for (size_t x = 0; x < 2; ++x) { darkSampleL += post2L[x]; darkSampleR += post2R[x]; }
            darkSampleL /= 2.0; darkSampleR /= 2.0;
        }
        ++avgPos;

        inputSampleL = (inputSampleL * (1.0 - avgSlewL)) + (darkSampleL * avgSlewL);
        inputSampleR = (inputSampleR * (1.0 - avgSlewR)) + (darkSampleR * avgSlewR);

        // ---- 6. HeadBump ----
        if (headBumpMix > 0.0)
        {
            const double damp = 0.0618 / std::sqrt (overallscale);

            headBumpL += inputSampleL * headBumpDrive;
            headBumpL -= headBumpL * headBumpL * headBumpL * damp;

            headBumpR += inputSampleR * headBumpDrive;
            headBumpR -= headBumpR * headBumpR * headBumpR * damp;

            const double biqL = (headBumpL * hdbA[hdb_a0]) + hdbA[hdb_sL1];
            hdbA[hdb_sL1] = (headBumpL * hdbA[hdb_a1]) - (biqL * hdbA[hdb_b1]) + hdbA[hdb_sL2];
            hdbA[hdb_sL2] = (headBumpL * hdbA[hdb_a2]) - (biqL * hdbA[hdb_b2]);

            const double bumpL = (biqL * hdbB[hdb_a0]) + hdbB[hdb_sL1];
            hdbB[hdb_sL1] = (biqL * hdbB[hdb_a1]) - (bumpL * hdbB[hdb_b1]) + hdbB[hdb_sL2];
            hdbB[hdb_sL2] = (biqL * hdbB[hdb_a2]) - (bumpL * hdbB[hdb_b2]);

            const double biqR = (headBumpR * hdbA[hdb_a0]) + hdbA[hdb_sR1];
            hdbA[hdb_sR1] = (headBumpR * hdbA[hdb_a1]) - (biqR * hdbA[hdb_b1]) + hdbA[hdb_sR2];
            hdbA[hdb_sR2] = (headBumpR * hdbA[hdb_a2]) - (biqR * hdbA[hdb_b2]);

            const double bumpR = (biqR * hdbB[hdb_a0]) + hdbB[hdb_sR1];
            hdbB[hdb_sR1] = (biqR * hdbB[hdb_a1]) - (bumpR * hdbB[hdb_b1]) + hdbB[hdb_sR2];
            hdbB[hdb_sR2] = (biqR * hdbB[hdb_a2]) - (bumpR * hdbB[hdb_b2]);

            inputSampleL += bumpL * headBumpMix;
            inputSampleR += bumpR * headBumpMix;
        }

        // ---- 7. Dubly decode ----
        {
            iirDecL = (iirDecL * (1.0 - iirDecFreq)) + (inputSampleL * iirDecFreq);
            double highPart = (inputSampleL - iirDecL) * 2.628;
            highPart += avgDecL;
            avgDecL = (inputSampleL - iirDecL) * 1.372;
            highPart = std::clamp (highPart, -1.0, 1.0);
            double dubly = std::fabs (highPart);
            if (dubly > 0.0)
            {
                const double adjust = std::log (1.0 + (255.0 * dubly)) / 2.40823996531;
                if (adjust > 0.0) dubly /= adjust;
                compDecL = (compDecL * (1.0 - iirDecFreq)) + (dubly * iirDecFreq);
                inputSampleL += (highPart * compDecL) * outlyAmount;
            }
        }
        {
            iirDecR = (iirDecR * (1.0 - iirDecFreq)) + (inputSampleR * iirDecFreq);
            double highPart = (inputSampleR - iirDecR) * 2.628;
            highPart += avgDecR;
            avgDecR = (inputSampleR - iirDecR) * 1.372;
            highPart = std::clamp (highPart, -1.0, 1.0);
            double dubly = std::fabs (highPart);
            if (dubly > 0.0)
            {
                const double adjust = std::log (1.0 + (255.0 * dubly)) / 2.40823996531;
                if (adjust > 0.0) dubly /= adjust;
                compDecR = (compDecR * (1.0 - iirDecFreq)) + (dubly * iirDecFreq);
                inputSampleR += (highPart * compDecR) * outlyAmount;
            }
        }

        // ---- 8. Output trim ----
        if (outputGain != 1.0)
        {
            inputSampleL *= outputGain;
            inputSampleR *= outputGain;
        }

        // ---- 9. ClipOnly3 (anti-aliased slew-aware output clipper) ----
        inputSampleL = processClipOnly3 (inputSampleL, fpdL, lastSampleL,
                                         wasPosClipL, wasNegClipL,
                                         intermediateL, slewL);
        inputSampleR = processClipOnly3 (inputSampleR, fpdR, lastSampleR,
                                         wasPosClipR, wasNegClipR,
                                         intermediateR, slewR);

        stepPrng (fpdL);
        stepPrng (fpdR);

        ioL = inputSampleL;
        ioR = inputSampleR;
    }

private:
    enum HeadBiquad
    {
        hdb_freq = 0,
        hdb_reso,
        hdb_a0,
        hdb_a1,
        hdb_a2,
        hdb_b1,
        hdb_b2,
        hdb_sL1,
        hdb_sL2,
        hdb_sR1,
        hdb_sR2,
        hdb_total
    };

    static inline void stepPrng (uint32_t& s) noexcept
    {
        s ^= s << 13;
        s ^= s >> 17;
        s ^= s << 5;
        if (s == 0u) s = 0x12345678u;
    }

    static inline double tapeHackSaturate (double x) noexcept
    {
        x = std::clamp (x, -2.305929007734908, 2.305929007734908);
        const double x2 = x * x;
        double empower  = x * x2;          // x^3
        x -= empower / 6.0;
        empower *= x2;                     // x^5
        x += empower / 69.0;
        empower *= x2;                     // x^7
        x -= empower / 2530.08;
        empower *= x2;                     // x^9
        x += empower / 224985.6;
        empower *= x2;                     // x^11
        x -= empower / 9979200.0;
        return x;
    }

    double processClipOnly3 (double inputSample,
                             uint32_t fpd,
                             double& lastSample,
                             bool& wasPosClip,
                             bool& wasNegClip,
                             std::array<double, 18>& intermediate,
                             std::array<double, 34>& slew) const noexcept
    {
        const double noise = 1.0 - ((static_cast<double> (fpd) / static_cast<double> (UINT32_MAX)) * 0.076);

        if (wasPosClip)
        {
            if (inputSample < lastSample) lastSample = (0.9085097 * noise) + (inputSample * (1.0 - noise));
            else                          lastSample = 0.94;
        }
        wasPosClip = false;
        if (inputSample > 0.9085097)
        {
            wasPosClip  = true;
            inputSample = (0.9085097 * noise) + (lastSample * (1.0 - noise));
        }

        if (wasNegClip)
        {
            if (inputSample > lastSample) lastSample = (-0.9085097 * noise) + (inputSample * (1.0 - noise));
            else                          lastSample = -0.94;
        }
        wasNegClip = false;
        if (inputSample < -0.9085097)
        {
            wasNegClip  = true;
            inputSample = (-0.9085097 * noise) + (lastSample * (1.0 - noise));
        }

        slew[static_cast<size_t> (spacing * 2)] = std::fabs (lastSample - inputSample);
        for (int x = spacing * 2; x > 0; --x)
            slew[static_cast<size_t> (x - 1)] = slew[static_cast<size_t> (x)];

        intermediate[static_cast<size_t> (spacing)] = inputSample;
        inputSample = lastSample;

        for (int x = spacing; x > 0; --x)
            intermediate[static_cast<size_t> (x - 1)] = intermediate[static_cast<size_t> (x)];
        lastSample = intermediate[0];

        if (wasPosClip || wasNegClip)
        {
            for (int x = spacing; x > 0; --x)
                lastSample += intermediate[static_cast<size_t> (x)];
            lastSample /= static_cast<double> (spacing);
        }

        double finalSlew = 0.0;
        for (int x = spacing * 2; x >= 0; --x)
            if (finalSlew < slew[static_cast<size_t> (x)])
                finalSlew = slew[static_cast<size_t> (x)];

        const double postclip = 0.94 / (1.0 + (finalSlew * 1.3986013));
        return std::clamp (inputSample, -postclip, postclip);
    }

    void updateCoefficients() noexcept
    {
        overallscale = std::max (0.5, sampleRate / 44100.0);

        spacing  = std::clamp (static_cast<int> (std::floor (overallscale)),       1, 16);
        slewsing = std::clamp (static_cast<int> (std::floor (overallscale * 2.0)), 2, 32);

        const double inScaled = paramInput * 2.0;
        inputGain = inScaled * inScaled;

        dublyAmount = paramTilt * 2.0;
        outlyAmount = std::max (-1.0, (1.0 - paramTilt) * -2.0);
        iirEncFreq  = std::clamp ((1.0 - paramShape) / overallscale, 0.0, 0.999);
        iirDecFreq  = std::clamp (paramShape / overallscale,         0.0, 0.999);

        const double f2 = paramFlutter * paramFlutter;
        const double f6 = f2 * f2 * f2;
        flutDepth       = std::min (498.0, f6 * overallscale * 50.0);
        flutFrequency   = (0.02 * paramFlutSpeed * paramFlutSpeed * paramFlutSpeed) / overallscale;

        biasVal   = (paramBias * 2.0) - 1.0;
        const double b2 = biasVal * biasVal;
        underBias = (biasVal > 0.0) ? 0.0 : ((b2 * b2 * 0.25) / overallscale);
        double overBias = (biasVal < 0.0)
                              ? (1.0 / overallscale)
                              : (std::pow (1.0 - biasVal, 3.0) / overallscale);

        // 9 golden-ratio slew thresholds: stage 9 (index 26) down to stage 1 (index 2)
        for (int stage = 8; stage >= 0; --stage)
        {
            gslew[static_cast<size_t> (stage * 3 + 2)] = overBias;
            overBias *= kPhi;
        }

        headBumpDrive = (paramHeadBump * 0.1) / overallscale;
        headBumpMix   = paramHeadBump * 0.5;

        const double freqA = std::clamp (paramHeadFreq / sampleRate, 0.0001, 0.45);
        const double freqB = freqA * 0.9375;
        const double reso  = 0.618033988749894848204586;

        auto setupBandpass = [reso] (std::array<double, hdb_total>& hdb, double freq) noexcept
        {
            hdb[hdb_freq] = freq;
            hdb[hdb_reso] = reso;
            hdb[hdb_a1]   = 0.0;
            const double K    = std::tan (kPi * freq);
            const double norm = 1.0 / (1.0 + K / reso + K * K);
            hdb[hdb_a0] = (K / reso) * norm;
            hdb[hdb_a2] = -hdb[hdb_a0];
            hdb[hdb_b1] = 2.0 * (K * K - 1.0) * norm;
            hdb[hdb_b2] = (1.0 - K / reso + K * K) * norm;
        };
        setupBandpass (hdbA, freqA);
        setupBandpass (hdbB, freqB);

        outputGain = paramOutput * 2.0;
    }

    // Parameters (defaults match Airwindows ToTape9: all 0.5 / 68.75 Hz)
    double sampleRate     = 44100.0;
    double paramInput     = 0.5;
    double paramTilt      = 0.5;
    double paramShape     = 0.5;
    double paramFlutter   = 0.5;
    double paramFlutSpeed = 0.5;
    double paramBias      = 0.5;
    double paramHeadBump  = 0.5;
    double paramHeadFreq  = 68.75;
    double paramOutput    = 0.5;

    // Derived coefficients
    double overallscale  = 1.0;
    int    spacing       = 1;
    int    slewsing      = 2;
    double inputGain     = 1.0;
    double dublyAmount   = 1.0;
    double outlyAmount   = -1.0;
    double iirEncFreq    = 0.5;
    double iirDecFreq    = 0.5;
    double flutDepth     = 0.0;
    double flutFrequency = 0.0;
    double biasVal       = 0.0;
    double underBias     = 0.0;
    double headBumpDrive = 0.05;
    double headBumpMix   = 0.25;
    double outputGain    = 1.0;

    // Dubly state
    double iirEncL = 0.0, iirDecL = 0.0, compEncL = 1.0, compDecL = 1.0, avgEncL = 0.0, avgDecL = 0.0;
    double iirEncR = 0.0, iirDecR = 0.0, compEncR = 1.0, compDecR = 1.0, avgEncR = 0.0, avgDecR = 0.0;

    // Flutter delay state
    std::array<double, 1002> dL {}, dR {};
    double sweepL = kPi, sweepR = kPi;
    double nextmaxL = 0.5, nextmaxR = 0.5;
    int    gcount = 0;

    // Bias 9-stage slew state (prevL, prevR, threshold) x 9
    std::array<double, 27> gslew {};

    // Tiny hysteresis
    double hysteresisL = 0.0, hysteresisR = 0.0;

    // HeadBump state
    double headBumpL = 0.0, headBumpR = 0.0;
    std::array<double, hdb_total> hdbA {}, hdbB {};

    // TapeHack2 moving-average stages
    std::array<double, 33> avg32L {},  avg32R {},  post32L {}, post32R {};
    std::array<double, 17> avg16L {},  avg16R {},  post16L {}, post16R {};
    std::array<double, 9>  avg8L {},   avg8R {},   post8L {},  post8R {};
    std::array<double, 5>  avg4L {},   avg4R {},   post4L {},  post4R {};
    std::array<double, 3>  avg2L {},   avg2R {},   post2L {},  post2R {};
    double lastDarkL = 0.0, lastDarkR = 0.0;
    int    avgPos = 0;

    // ClipOnly3 state
    double lastSampleL = 0.0, lastSampleR = 0.0;
    std::array<double, 18> intermediateL {}, intermediateR {};
    std::array<double, 34> slewL {}, slewR {};
    bool wasPosClipL = false, wasNegClipL = false;
    bool wasPosClipR = false, wasNegClipR = false;

    // PRNG state
    uint32_t fpdL = 0x12345678u;
    uint32_t fpdR = 0x87654321u;
};

} // namespace ob8::dsp
