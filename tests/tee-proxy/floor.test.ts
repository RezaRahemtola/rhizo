import { describe, expect, it } from "vitest";
import { DEFAULT_TCB_FLOOR, parseTcbFloor, tcbFloorFromEnv } from "../../src/tee-proxy/floor.js";

describe("TCB floor", () => {
  it("parses all four components and an optional fmc", () => {
    expect(parseTcbFloor("bootloader=9,tee=0,snp=21,microcode=84")).toEqual({
      bootloader: 9,
      tee: 0,
      snp: 21,
      microcode: 84,
    });
    expect(parseTcbFloor(" microcode=1, snp=2 ,tee=3,bootloader=4,fmc=5")).toEqual({
      bootloader: 4,
      tee: 3,
      snp: 2,
      microcode: 1,
      fmc: 5,
    });
  });

  it.each([
    "",
    "bootloader=9,tee=0,snp=21",
    "bootloader=9,tee=0,snp=21,microcode=x",
    "bootloader=9,tee=0,snp=21,microcode=-1",
    "bootloader=9,tee=0,snp=21,microcode=256",
    "bootloader=9,tee=0,snp=21,microcode=84,ucode=1",
    "bootloader=9,bootloader=9,tee=0,snp=21,microcode=84",
    "bootloader:9,tee=0,snp=21,microcode=84",
  ])("rejects %j", (s) => {
    expect(() => parseTcbFloor(s)).toThrow(/TEE_TCB_FLOOR/);
  });

  it("defaults to the network floor when the env is unset or blank", () => {
    expect(DEFAULT_TCB_FLOOR).toEqual({ bootloader: 9, tee: 0, snp: 21, microcode: 84 });
    expect(tcbFloorFromEnv(undefined)).toEqual(DEFAULT_TCB_FLOOR);
    expect(tcbFloorFromEnv("  ")).toEqual(DEFAULT_TCB_FLOOR);
    expect(tcbFloorFromEnv("bootloader=10,tee=0,snp=22,microcode=90").bootloader).toBe(10);
  });
});
