package viewer

import (
	"fmt"
	"strings"
	"testing"
)

func TestViewerOTPPrecedence(t *testing.T) {
	cases := []struct{ raw, subject, text, web, want string }{
		{"2026", "Your 2026 order", "验证码 739201，5分钟内有效", "", "739201"},
		{"2026", "Verify your email", "© 2026", "", ""},
		{"2026", "Verify your email", "code: 2026", "", "2026"},
		{"2026", "Confirm", "2026-12-27 code: 000321", "", "000321"},
		{"85314", "Login", "Your verification code is 04298. PMB 85314, Sample City, CA 95320.", "", "04298"},
		{"048764", "你的临时 ChatGPT 登录代码", "", "<style>.x{color:#123456}</style>输入此临时验证码：048764", "048764"},
		{"", "073814 是您的登入驗證碼", "", "", "073814"},
		{"123456", "Your code: 123456", "123456", "<head><title>確認碼：000001</title></head><!-- 驗證碼：000002 --><style>確認碼：000003</style><script>驗證碼：000004</script><b>驗證&#30908;</b>&nbsp;：<span>０００００５</span>", "000005"},
		{"", "確認你的電子郵件地址", "", "<p>確認碼&nbsp;：&nbsp;<b>000053</b></p>", "000053"},
		{"", "通知", "確認碼：123456AB", "", ""},
		{"", "通知", "確認碼：2026-12-27", "", ""},
		{"85314", "Your secure link is here", "", "", ""},
		{"123456", "Verify your email", "", "", "123456"},
	}
	for i, c := range cases {
		if got := cleanOTP(c.raw, c.subject, c.text, c.web); got != c.want {
			t.Errorf("case %d: got %q, want %q", i, got, c.want)
		}
	}
}

func FuzzViewerOTP(f *testing.F) {
	for _, n := range []uint32{0, 12, 123456, 2026, 999999} {
		f.Add(n)
	}
	f.Fuzz(func(t *testing.T, n uint32) {
		code := fmt.Sprintf("%06d", n%1000000)
		wide := strings.Map(func(c rune) rune { return '０' + c - '0' }, code)
		for _, label := range []string{"確認碼", "安全碼", "臨時代碼", "一次性密碼", "登錄碼", "驗證代碼"} {
			if got := cleanOTP("", "通知", label+"為："+wide, ""); got != code {
				t.Fatalf("label %s got %q", label, got)
			}
		}
		for _, body := range []string{"PMB " + code, "ZIP code: " + code, "mailto:" + code, "x" + code + "x", "<style>#" + code + "</style>", "<a href='https://example.test/" + code + "'>link</a>", "<!-- code: " + code + " -->"} {
			if got := cleanOTP(code, "Verify your email", "", body); got != "" {
				t.Fatalf("false positive for %q", body)
			}
		}
	})
}
