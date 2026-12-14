import { describe, expect, it } from "vite-plus/test";

import {
  cropRectForElement,
  detectRecordingSupport,
  formatRecordingClock,
  pickRecordingMimeType,
  recordingFileStem,
  roundEvenDimension,
} from "./androidCompareRecording";

describe("pickRecordingMimeType", () => {
  it("prefers high-profile H.264 MP4", () => {
    expect(pickRecordingMimeType(() => true)).toBe("video/mp4;codecs=avc1.640033");
  });

  it("falls back through baseline MP4, plain MP4 and WebM in order", () => {
    const tried: string[] = [];
    const only = (supported: string) => (mimeType: string) => {
      tried.push(mimeType);
      return mimeType === supported;
    };
    expect(pickRecordingMimeType(only("video/mp4;codecs=avc1.42E01E"))).toBe(
      "video/mp4;codecs=avc1.42E01E",
    );
    expect(pickRecordingMimeType(only("video/webm;codecs=vp8"))).toBe("video/webm;codecs=vp8");
    expect(tried.slice(2)).toEqual([
      "video/mp4;codecs=avc1.640033",
      "video/mp4;codecs=avc1.42E01E",
      "video/mp4",
      "video/webm;codecs=vp9",
      "video/webm;codecs=vp8",
    ]);
  });

  it("returns undefined when nothing is supported", () => {
    expect(pickRecordingMimeType(() => false)).toBeUndefined();
  });
});

describe("roundEvenDimension", () => {
  it("rounds to an even integer of at least 2", () => {
    expect(roundEvenDimension(801)).toBe(802);
    expect(roundEvenDimension(800.4)).toBe(800);
    expect(roundEvenDimension(803.2)).toBe(804);
    expect(roundEvenDimension(1)).toBe(2);
    expect(roundEvenDimension(0)).toBe(2);
    expect(roundEvenDimension(-40)).toBe(2);
    expect(roundEvenDimension(Number.NaN)).toBe(2);
  });
});

describe("cropRectForElement", () => {
  const stage = { left: 100.4, top: 50, width: 801, height: 700 };

  it("maps CSS pixels one to one at DPR 1", () => {
    expect(
      cropRectForElement(stage, { width: 1440, height: 900 }, { width: 1440, height: 900 }),
    ).toEqual({ sx: 100, sy: 50, sw: 800, sh: 700, outWidth: 800, outHeight: 700 });
  });

  it("scales to device pixels at DPR 2", () => {
    expect(
      cropRectForElement(stage, { width: 1440, height: 900 }, { width: 2880, height: 1800 }),
    ).toEqual({ sx: 201, sy: 100, sw: 1602, sh: 1400, outWidth: 1602, outHeight: 1400 });
  });

  it("clamps a stage that runs past the frame", () => {
    const crop = cropRectForElement(
      { left: -20, top: 600, width: 500, height: 700 },
      { width: 1000, height: 800 },
      { width: 2000, height: 1600 },
    );
    expect(crop).toEqual({ sx: 0, sy: 1200, sw: 960, sh: 400, outWidth: 960, outHeight: 400 });
    expect(crop.sx + crop.sw).toBeLessThanOrEqual(2000);
    expect(crop.sy + crop.sh).toBeLessThanOrEqual(1600);
  });

  it("always yields even output dimensions", () => {
    for (const width of [301, 302.7, 999, 1]) {
      const crop = cropRectForElement(
        { left: 3, top: 7, width, height: width + 1 },
        { width: 1280, height: 1280 },
        { width: 1280, height: 1280 },
      );
      expect(crop.outWidth % 2).toBe(0);
      expect(crop.outHeight % 2).toBe(0);
      expect(crop.outWidth).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("detectRecordingSupport", () => {
  const browser = {
    navigator: { mediaDevices: { getDisplayMedia: () => Promise.resolve() } },
    MediaRecorder: () => undefined,
  };

  it("is unavailable in the desktop app", () => {
    expect(detectRecordingSupport({ ...browser, desktopBridge: {} })).toEqual({
      supported: false,
      reason: "desktop",
    });
  });

  it("needs getDisplayMedia and MediaRecorder", () => {
    expect(detectRecordingSupport({ MediaRecorder: () => undefined, navigator: {} })).toEqual({
      supported: false,
      reason: "browser",
    });
    expect(detectRecordingSupport({ navigator: browser.navigator })).toEqual({
      supported: false,
      reason: "browser",
    });
    expect(detectRecordingSupport(undefined)).toEqual({ supported: false, reason: "browser" });
  });

  it("picks Element Capture, then Region Capture, then the canvas crop", () => {
    const target = { fromElement: () => Promise.resolve({}) };
    expect(
      detectRecordingSupport({ ...browser, RestrictionTarget: target, CropTarget: target }),
    ).toEqual({ supported: true, strategy: "restriction" });
    expect(detectRecordingSupport({ ...browser, CropTarget: target })).toEqual({
      supported: true,
      strategy: "crop",
    });
    expect(detectRecordingSupport({ ...browser, desktopBridge: undefined })).toEqual({
      supported: true,
      strategy: "canvas",
    });
  });
});

describe("recording names", () => {
  it("formats elapsed seconds as MM:SS", () => {
    expect(formatRecordingClock(0)).toBe("00:00");
    expect(formatRecordingClock(65.9)).toBe("01:05");
    expect(formatRecordingClock(600)).toBe("10:00");
  });

  it("builds a stem the environment accepts", () => {
    expect(recordingFileStem("LoginScreen · Dark")).toBe("compare-LoginScreen-Dark");
    expect(recordingFileStem("登录")).toBe("compare");
    expect(recordingFileStem("x".repeat(200))).toMatch(/^[a-zA-Z0-9_-]{1,80}$/);
  });
});
