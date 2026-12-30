package sendericon

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
)

// Only serve our own rasterized PNG. Drop metadata, extra frames and any
// trailing content, and bound both the input size and pixel allocation.
func normalizeImage(raw []byte) []byte {
	if len(raw) < 6 || len(raw) > 512<<10 {
		return nil
	}
	var src image.Image
	if bytes.HasPrefix(raw, []byte{0, 0, 1, 0}) {
		src = decodeICO(raw)
	} else {
		src = decodeRaster(raw)
	}
	if src == nil {
		return nil
	}
	r := src.Bounds()
	size := max(r.Dx(), r.Dy(), 64)
	if r.Empty() || size > 512 {
		return nil
	}
	w, h := max(1, r.Dx()*64/size), max(1, r.Dy()*64/size)
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			// Average premultiplied samples so transparent edges stay clean.
			var red, green, blue, alpha, n uint64
			for j := y * r.Dy() / h; j < (y+1)*r.Dy()/h; j++ {
				for i := x * r.Dx() / w; i < (x+1)*r.Dx()/w; i++ {
					a, b, c, d := src.At(r.Min.X+i, r.Min.Y+j).RGBA()
					red, green, blue, alpha, n = red+uint64(a), green+uint64(b), blue+uint64(c), alpha+uint64(d), n+1
				}
			}
			if alpha != 0 {
				dst.SetNRGBA(x, y, color.NRGBA{R: uint8(red * 255 / alpha), G: uint8(green * 255 / alpha), B: uint8(blue * 255 / alpha), A: uint8(alpha / n >> 8)})
			}
		}
	}
	var out bytes.Buffer
	if png.Encode(&out, dst) != nil {
		return nil
	}
	return out.Bytes()
}

func decodeRaster(raw []byte) image.Image {
	cfg, kind, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || (kind != "png" && kind != "jpeg" && kind != "gif") || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 512 || cfg.Height > 512 {
		return nil
	}
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil
	}
	return img
}

// Pick one frame only, even if many directory entries point to the same bytes.
func decodeICO(raw []byte) image.Image {
	le := binary.LittleEndian
	count := int(le.Uint16(raw[4:]))
	if count < 1 || count > 64 || len(raw) < 6+16*count {
		return nil
	}
	var frame []byte
	var w, h int
	for i := range count {
		entry := raw[6+16*i:]
		length, offset := int64(le.Uint32(entry[8:])), int64(le.Uint32(entry[12:]))
		if offset < int64(6+16*count) || length < 40 || offset+length > int64(len(raw)) {
			continue
		}
		data := raw[offset : offset+length]
		if !bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")) && (le.Uint32(data) != 40 || le.Uint32(data[16:]) != 0 || (le.Uint16(data[14:]) != 24 && le.Uint16(data[14:]) != 32)) {
			continue
		}
		width, height := int(entry[0]), int(entry[1])
		if width == 0 {
			width = 256
		}
		if height == 0 {
			height = 256
		}
		if width*height > w*h {
			frame, w, h = data, width, height
		}
	}
	if frame == nil {
		return nil
	}
	if frame[0] != 40 {
		return decodeRaster(frame)
	}
	// Uncompressed BITMAPINFOHEADER, followed by bottom-up BGR(A) and
	// an optional 1-bit AND mask. Use the trusted directory dimensions.
	if le.Uint32(frame[4:]) != uint32(w) || le.Uint32(frame[8:]) != uint32(h*2) || le.Uint16(frame[12:]) != 1 || le.Uint32(frame[32:]) != 0 {
		return nil
	}
	bpp := int(le.Uint16(frame[14:])) / 8
	stride, maskStride := (w*bpp+3)&^3, (w+31)/32*4
	if len(frame) < 40+stride*h {
		return nil
	}
	pixels, mask := frame[40:40+stride*h], frame[40+stride*h:]
	hasAlpha := false
	if bpp == 4 {
		for i := 3; i < len(pixels); i += 4 {
			if pixels[i] != 0 {
				hasAlpha = true
				break
			}
		}
	}
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			p := pixels[y*stride+x*bpp:]
			a := byte(255)
			if hasAlpha {
				a = p[3]
			} else if len(mask) >= maskStride*h && mask[y*maskStride+x/8]&(128>>(x%8)) != 0 {
				a = 0
			}
			dst.SetNRGBA(x, h-1-y, color.NRGBA{R: p[2], G: p[1], B: p[0], A: a})
		}
	}
	return dst
}
