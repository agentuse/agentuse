import { describe, expect, it } from "bun:test";
import { urlAtClick } from "./terminal-links";

describe("urlAtClick", () => {
  const url = "https://artifacts-m5.example.net/p/proj_1/report";
  const line = `Report: ${url}.`;
  it("finds the address under the click, without the full stop after it", () => {
    expect(urlAtClick(line, line, 20)).toBe(url);
    expect(urlAtClick(line, line, 3)).toBeUndefined();
  });

  it("finds an address that wrapped onto the next row, and nothing at the start of the first", () => {
    const [first, second] = [line.slice(0, 30), line.slice(30)];
    expect(urlAtClick(line, second, 5)).toBe(url);
    expect(urlAtClick(line, first, 2)).toBeUndefined();
  });

  it("keeps a closing bracket that belongs to the address", () => {
    const text = "see (https://en.wikipedia.org/wiki/Go_(game)).";
    expect(urlAtClick(text, text, 10)).toBe("https://en.wikipedia.org/wiki/Go_(game)");
  });
});
