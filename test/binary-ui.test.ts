import { describe, expect, it } from 'vitest';
import {
  MAX_SCROLL_PX,
  describeClassVersion,
  formatSize,
  fromVirtualScroll,
  hexOffset,
  isBinaryPath,
  isClassFile,
  javaVersionForMajor,
  pagesForRange,
  parseOffset,
  printableChar,
  rowForOffset,
  spacerHeight,
  toVirtualScroll,
  totalRows,
  visibleRowRange,
} from '../src/renderer/ui/binaryUtil';

describe('parseOffset', () => {
  it('parses hex and decimal forms', () => {
    expect(parseOffset('0x1f0')).toBe(0x1f0);
    expect(parseOffset('0X1F0')).toBe(0x1f0);
    expect(parseOffset('  496 ')).toBe(496);
    expect(parseOffset('1f0h')).toBe(0x1f0);
    expect(parseOffset('ff')).toBe(255);
    expect(parseOffset('1_000')).toBe(1000);
  });
  it('rejects garbage', () => {
    expect(parseOffset('')).toBeNull();
    expect(parseOffset('0x')).toBeNull();
    expect(parseOffset('-5')).toBeNull();
    expect(parseOffset('12zz')).toBeNull();
  });
});

describe('formatSize', () => {
  it('formats human readable sizes', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(1023)).toBe('1023 B');
    expect(formatSize(1024)).toBe('1 KB');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(64 * 1024 * 1024)).toBe('64 MB');
    expect(formatSize(250 * 1024)).toBe('250 KB');
    expect(formatSize(-1)).toBe('0 B');
  });
});

describe('java versions', () => {
  it('maps class file majors', () => {
    expect(javaVersionForMajor(52)).toBe('8');
    expect(javaVersionForMajor(55)).toBe('11');
    expect(javaVersionForMajor(61)).toBe('17');
    expect(javaVersionForMajor(65)).toBe('21');
    expect(javaVersionForMajor(49)).toBe('5');
    expect(javaVersionForMajor(46)).toBe('1.2');
    expect(javaVersionForMajor(30)).toBeNull();
  });
  it('describes a version string', () => {
    expect(describeClassVersion('65.0')).toBe('Java 21 (class file 65.0)');
    expect(describeClassVersion('65.65535')).toBe('Java 21 preview (class file 65.65535)');
    expect(describeClassVersion('abc')).toBe('class file abc');
  });
});

describe('row math', () => {
  it('computes rows and offsets', () => {
    expect(totalRows(0)).toBe(0);
    expect(totalRows(16)).toBe(1);
    expect(totalRows(17)).toBe(2);
    expect(rowForOffset(0x1f0)).toBe(31);
    expect(hexOffset(0x1f0)).toBe('000001F0');
    expect(printableChar(0x41)).toBe('A');
    expect(printableChar(0)).toBe('.');
  });
  it('computes the visible range with overscan', () => {
    expect(visibleRowRange(0, 200, 20, 1000, 0)).toEqual({ start: 0, end: 11 });
    expect(visibleRowRange(400, 200, 20, 1000, 5)).toEqual({ start: 15, end: 36 });
    expect(visibleRowRange(19990, 200, 20, 1000, 5)).toEqual({ start: 994, end: 1000 });
    expect(visibleRowRange(0, 200, 20, 0)).toEqual({ start: 0, end: 0 });
    expect(visibleRowRange(0, 200, 20, 3, 8)).toEqual({ start: 0, end: 3 });
  });
  it('lists pages covering a range', () => {
    expect(pagesForRange(0, 10, 512)).toEqual([0]);
    expect(pagesForRange(500, 530, 512)).toEqual([0, 1]);
    expect(pagesForRange(1024, 1024, 512)).toEqual([]);
  });
});

describe('scaled scrolling', () => {
  it('is identity for small content', () => {
    expect(spacerHeight(1000)).toBe(1000);
    expect(toVirtualScroll(300, 200, 1000, 1000)).toBe(300);
    expect(fromVirtualScroll(300, 200, 1000, 1000)).toBe(300);
  });
  it('scales very tall content and round-trips', () => {
    const content = (64 * 1024 * 1024 / 16) * 20;
    const spacer = spacerHeight(content);
    expect(spacer).toBe(MAX_SCROLL_PX);
    const viewport = 600;
    expect(toVirtualScroll(spacer - viewport, viewport, content, spacer)).toBeCloseTo(content - viewport);
    const v = 12_345_678;
    expect(toVirtualScroll(fromVirtualScroll(v, viewport, content, spacer), viewport, content, spacer)).toBeCloseTo(v, 3);
  });
});

describe('file types', () => {
  it('detects binary and class files', () => {
    expect(isBinaryPath('C:\\x\\Foo.class')).toBe(true);
    expect(isBinaryPath('/a/b/lib.SO')).toBe(true);
    expect(isBinaryPath('/a/b/img.jpeg')).toBe(true);
    expect(isBinaryPath('/a/b/app.js')).toBe(false);
    expect(isBinaryPath('/a/b/archive.jar')).toBe(false);
    expect(isBinaryPath('/a/.bin/node')).toBe(false);
    expect(isClassFile('Foo.class')).toBe(true);
    expect(isClassFile('Foo.java')).toBe(false);
  });
});
