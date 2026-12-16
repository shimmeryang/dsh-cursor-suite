/**
 * Unit tests for lib/cursor/proto.js: wire-format bounds, deterministic Struct
 * encoding, shared UTF-8 codecs and exact 64-bit varint handling.
 * Run: node --test lib/cursor/proto.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Reader, Writer, concatBytes, decodeValue, encodeValue, varintEncode } from "./proto.js";

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const fromHex = (text) => Uint8Array.from(Buffer.from(text, "hex"));

test("G4N-03: Reader.skip accepts fixed64 and fixed32 within bounds and rejects truncation", () => {
	const fixed64 = concatBytes([Uint8Array.of(0x09), fromHex("0102030405060708")]);
	const reader64 = new Reader(fixed64);
	assert.equal(reader64.tag().wireType, 1);
	reader64.skip(1);
	assert.equal(reader64.done, true);
	assert.equal(reader64.pos, fixed64.length);

	const fixed32 = concatBytes([Uint8Array.of(0x0d), fromHex("a1b2c3d4"), Uint8Array.of(0x7f)]);
	const reader32 = new Reader(fixed32);
	assert.equal(reader32.tag().wireType, 5);
	reader32.skip(5);
	assert.equal(reader32.pos, 5);
	assert.equal(reader32.varint(), 0x7f);

	for (const available of [0, 1, 7]) {
		const truncated64 = new Reader(new Uint8Array(available));
		assert.throws(() => truncated64.skip(1), /truncated fixed64/);
	}
	for (const available of [0, 1, 3]) {
		const truncated32 = new Reader(new Uint8Array(available));
		assert.throws(() => truncated32.skip(5), /truncated fixed32/);
	}
	// A view with a non-zero byteOffset must only see its own window.
	const backing = concatBytes([Uint8Array.of(0xaa, 0xbb, 0xcc), Uint8Array.of(0x09), fromHex("1112131415161718"), fromHex("aabb")]);
	assert.equal(backing[3], 0x09);
	const view = backing.subarray(3, 12);
	const scoped = new Reader(view);
	assert.equal(scoped.tag().wireType, 1);
	scoped.skip(1);
	assert.equal(scoped.done, true);
	const shortView = backing.subarray(3, 10);
	const shortReader = new Reader(shortView);
	assert.throws(() => shortReader.skip(1), /truncated fixed64/);
	assert.throws(() => new Reader(Uint8Array.of(1)).skip(3), /unsupported wire type 3/);
});

test("G4N-03: decodeValue skips unknown fixed64/fixed32 fields without throwing", () => {
	const unknownFixed = concatBytes([
		Uint8Array.of(0x09), fromHex("0102030405060708"), // field 1 fixed64 (unknown wire type for Value)
		Uint8Array.of(0x15), fromHex("aabbccdd"), // field 2 fixed32
	]);
	assert.equal(decodeValue(unknownFixed), null, "no known field falls through to null");
	const withString = concatBytes([unknownFixed, new Writer().string(3, "after-fixed").finish()]);
	assert.equal(decodeValue(withString), "after-fixed");
});

test("G4N-04: encodeValue produces identical bytes for Struct values with different key insertion order", () => {
	const first = encodeValue({ zeta: 1, alpha: { beta: true, gamma: "x" }, middle: [3, { y: 2, x: 1 }] });
	const second = encodeValue({ middle: [3, { x: 1, y: 2 }], alpha: { gamma: "x", beta: true }, zeta: 1 });
	assert.equal(hex(first), hex(second));
	assert.deepEqual(decodeValue(first), { alpha: { beta: true, gamma: "x" }, middle: [3, { x: 1, y: 2 }], zeta: 1 });
	assert.deepEqual(decodeValue(second), decodeValue(first));
	assert.equal(hex(encodeValue({ b: 1, a: 2 })), hex(encodeValue({ a: 2, b: 1 })));
	assert.notEqual(hex(encodeValue({ a: 2, b: 1 })), hex(encodeValue({ a: 1, b: 2 })));

	// Encoded Struct.FieldsEntry keys appear in sorted order on the wire.
	const structReader = new Reader(first);
	const structField = structReader.bytes(); // field 5 struct_value payload
	const structPayload = decodeValueStructPayload(first);
	const keys = [];
	for (const entryBytes of structEntries(structPayload)) {
		const entryReader = new Reader(entryBytes);
		while (!entryReader.done) {
			const tag = entryReader.tag();
			if (tag.field === 1 && tag.wireType === 2) keys.push(entryReader.string());
			else entryReader.skip(tag.wireType);
		}
	}
	assert.deepEqual(keys, ["alpha", "middle", "zeta"]);
	assert.ok(structField.length > 0);
});

/** Extract the Struct message payload from encoded google.protobuf.Value bytes. */
function decodeValueStructPayload(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const tag = reader.tag();
		if (tag.field === 5 && tag.wireType === 2) return reader.bytes();
		reader.skip(tag.wireType);
	}
	throw new Error("no struct_value");
}

function* structEntries(structPayload) {
	const reader = new Reader(structPayload);
	while (!reader.done) {
		const tag = reader.tag();
		if (tag.field === 1 && tag.wireType === 2) yield reader.bytes();
		else reader.skip(tag.wireType);
	}
}

test("G4N-05: Writer.string and Reader.string round-trip UTF-8 across repeated calls", () => {
	const samples = ["", "plain ascii", "中文密钥-密钥", "emoji 😀🚀", "mixed \u0000 nul and \ufffd"];
	for (let round = 0; round < 3; round++) {
		for (const sample of samples) {
			const encoded = new Writer().string(1, sample).finish();
			const reader = new Reader(encoded);
			assert.equal(reader.tag().field, 1);
			assert.equal(reader.string(), sample);
			assert.equal(reader.done, true);
		}
	}
	// A multi-byte character split across two fields must decode independently.
	const writer = new Writer().string(1, "密钥").string(2, "🔑").bytes(3, Uint8Array.of(0xff, 0xfe));
	const reader = new Reader(writer.finish());
	reader.tag();
	assert.equal(reader.string(), "密钥");
	reader.tag();
	assert.equal(reader.string(), "🔑");
	assert.equal(reader.tag().field, 3);
	assert.deepEqual(Array.from(reader.bytes()), [0xff, 0xfe]);
	assert.throws(() => new Reader(concatBytes([Uint8Array.of(0x0a, 0x05), Uint8Array.of(0x61)])).bytes(), /truncated bytes/);
});

test("G4N-06: varintEncode and varintBigInt handle unsigned 64-bit values exactly", () => {
	const cases = [
		0n, 1n, 127n, 128n, 300n, 16384n,
		0xffffffffn, 0x1_0000_0000n,
		9007199254740991n, 9007199254740992n, 9007199254740993n,
		(1n << 53n) + 1n, (1n << 62n) + 12345n,
		(1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n,
	];
	for (const value of cases) {
		const encoded = varintEncode(value);
		const reader = new Reader(encoded);
		assert.equal(typeof reader.varintBigInt(), "bigint");
		assert.equal(new Reader(encoded).varintBigInt(), value, `exact decode of ${value}`);
		const check = new Reader(encoded);
		check.varintBigInt();
		assert.equal(check.done, true);
	}
	assert.equal(hex(varintEncode(300n)), "ac02");
	assert.equal(hex(varintEncode(300)), "ac02");
	assert.equal(new Reader(varintEncode(9007199254740993n)).varintBigInt(), 9007199254740993n);
	assert.equal(new Reader(varintEncode((1n << 64n) - 1n)).varint(), Number((1n << 64n) - 1n));
	assert.deepEqual(Array.from(varintEncode(1n << 64n)), [0x00], "BigInt wraps modulo 2^64 like unsigned protobuf fields");
	assert.equal(varintEncode(18446744073709551615n).length, 10);
	assert.equal(varintEncode(-1n).length, 10);
});

test("G4N-06: negative values use 10-byte two's-complement varints and number inputs stay compatible", () => {
	const minusOne = varintEncode(-1);
	assert.equal(minusOne.length, 10);
	assert.equal(hex(minusOne), "ffffffffffffffffff01");
	assert.equal(new Reader(minusOne).varintBigInt(), (1n << 64n) - 1n);
	assert.equal(hex(varintEncode(-1n)), hex(minusOne));
	assert.equal(hex(varintEncode(-128)), "80ffffffffffffffff01");
	assert.equal(new Reader(varintEncode(-128)).varintBigInt(), (1n << 64n) - 128n);
	assert.equal(new Reader(varintEncode(Number.MIN_SAFE_INTEGER)).varintBigInt(), BigInt(Number.MIN_SAFE_INTEGER) + (1n << 64n));
	assert.equal(new Reader(varintEncode(42)).varint(), 42);
	assert.equal(new Writer().varint(3, -1).finish().length, 11, "tag byte plus ten-byte negative varint");
	// Number compatibility: values outside the safe range still decode numerically.
	assert.equal(new Reader(varintEncode(1n << 63n)).varint(), Number(1n << 63n));
});

test("G4N-06: truncated, overlong and malformed varints are rejected", () => {
	assert.throws(() => new Reader(new Uint8Array(0)).varintBigInt(), /truncated varint/);
	assert.throws(() => new Reader(Uint8Array.of(0x80)).varintBigInt(), /truncated varint/);
	assert.throws(() => new Reader(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80)).varintBigInt(), /varint too long/);
	assert.throws(() => new Reader(new Uint8Array(10).fill(0xff)).varintBigInt(), /varint too long/);
	assert.throws(() => new Reader(new Uint8Array(10).fill(0xff)).varint(), /varint too long/);
	assert.throws(() => new Reader(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02)).varintBigInt(), /varint too long/);
	// The variable reader must not consume past the failed tenth byte.
	const tooLong = new Reader(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02));
	assert.throws(() => tooLong.varintBigInt(), /varint too long/);
	assert.equal(tooLong.pos, 10);
	// Exactly ten bytes ending in 0x01 is the largest 64-bit value and is valid.
	const max = new Reader(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01));
	assert.equal(max.varintBigInt(), (1n << 64n) - 1n);
	assert.equal(max.done, true);
});

test("existing wire helpers keep their established bytes", () => {
	const writer = new Writer().varint(1, 150).string(2, "testing").double(3, 1.5);
	const bytes = writer.finish();
	assert.equal(hex(bytes.subarray(0, 3)), "089601");
	assert.deepEqual(encodeValue(null), Uint8Array.of(0x08, 0x00));
	assert.deepEqual(encodeValue(true), Uint8Array.of(0x20, 0x01));
	assert.equal(decodeValue(encodeValue(12.5)), 12.5);
	assert.deepEqual(decodeValue(encodeValue([1, "two", null])), [1, "two", null]);
});
