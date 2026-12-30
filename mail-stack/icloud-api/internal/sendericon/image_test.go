package sendericon

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"testing"
)

func wrapIconForTest(data []byte, w, h int) []byte {
	raw := make([]byte, 22)
	raw[2], raw[4], raw[6], raw[7] = 1, 1, byte(w), byte(h)
	binary.LittleEndian.PutUint32(raw[14:], uint32(len(data)))
	raw[18] = 22
	return append(raw, data...)
}

func TestNormalizeImage(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 128, 96))
	img.SetNRGBA(0, 0, color.NRGBA{R: 255, A: 255})
	var p, g, j bytes.Buffer
	if png.Encode(&p, img) != nil || jpeg.Encode(&j, img, nil) != nil || gif.Encode(&g, img, nil) != nil {
		t.Fatal("fixture")
	}
	for _, raw := range [][]byte{p.Bytes(), g.Bytes(), j.Bytes(), wrapIconForTest(p.Bytes(), 128, 96)} {
		const tail = "UNTRUSTED_TRAILER"
		got := normalizeImage(append(raw, tail...))
		out, err := png.Decode(bytes.NewReader(got))
		if err != nil || out.Bounds() != image.Rect(0, 0, 64, 48) || bytes.Contains(got, []byte(tail)) {
			t.Fatalf("invalid normalized PNG: %v", err)
		}
	}
}

func TestIconDIB(t *testing.T) {
	for _, bits := range []byte{24, 32} {
		frame := make([]byte, 56)
		frame[0], frame[4], frame[8], frame[12], frame[14] = 40, 1, 4, 1, bits
		frame[42] = 255 // bottom row red
		frame[52] = 128 // top row transparent
		img, err := png.Decode(bytes.NewReader(normalizeImage(wrapIconForTest(frame, 1, 2))))
		if err != nil {
			t.Fatal(err)
		}
		if r, _, _, a := img.At(0, 1).RGBA(); r != 65535 || a != 65535 {
			t.Error("missing bottom row")
		}
		if _, _, _, a := img.At(0, 0).RGBA(); a != 0 {
			t.Error("AND mask ignored")
		}
	}
}

func TestRejectUnsafeIcon(t *testing.T) {
	var p bytes.Buffer
	if err := png.Encode(&p, image.NewGray(image.Rect(0, 0, 513, 1))); err != nil {
		t.Fatal(err)
	}
	bad := wrapIconForTest(make([]byte, 40), 1, 1)
	binary.LittleEndian.PutUint32(bad[18:], ^uint32(0))
	for _, raw := range [][]byte{nil, []byte("<svg/>"), make([]byte, 513<<10), p.Bytes(), bad, wrapIconForTest(p.Bytes(), 1, 1), {0, 0, 1, 0, 255, 255}} {
		if normalizeImage(raw) != nil {
			t.Fatal("unexpected acceptance")
		}
	}
}
