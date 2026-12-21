// Built locally by `npm run setup` with the C# compiler that ships with Windows
// (.NET Framework 4), so it uses C# 5 syntax only.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Observatory")]

namespace Observatory
{
    sealed class Settings
    {
        public string node;
        public string repo;
        public string config;
        public string dataFolder;
        public int port;
    }

    sealed class LimitRow
    {
        public string Engine, Name, Percent, Resets, Tone;
        // "as of Tue 9:50 AM" when the value is an old reading. Drawn on its own line under the row.
        public string AsOf;
        // Share used, 0 to 1, or null when Unknown.
        public double? Fraction;
        // "37 requests": a count of use for a limit that was never read. It is no share, so it gets no bar.
        public bool Counted { get { return !Fraction.HasValue && Percent.Length > 0 && char.IsDigit(Percent[0]) && !Percent.EndsWith("%", StringComparison.Ordinal); } }
        // The whole row in words, for the tooltip, so nothing cut short is lost.
        public string Label
        {
            get
            {
                var parts = new List<string> { Name, Percent.EndsWith("%", StringComparison.Ordinal) ? Percent + " used" : Percent };
                if (Resets != null) parts.Add("resets " + Resets);
                if (AsOf != null) parts.Add(AsOf);
                return string.Join(", ", parts);
            }
        }
    }

    sealed class SessionRow
    {
        public string Title, Machine, Rate;
    }

    sealed class FlagRow
    {
        public int Count;
        public string Subject, Text;
    }

    sealed class EngineRow
    {
        // Headline and Resets are the hub's stored words for this engine (lib/forecast.mjs), shown as they are.
        public string Id, Name, Status, Headline, Window, Resets;
        public double? Remaining;
    }

    sealed class PanelState
    {
        public const double Low = 15;
        public const string GlanceSchema = "observatory-glance/1";
        // Copies of lib/freshness.mjs. test/repo-rules.test.mjs checks they match.
        public const double ReadingFreshMinutes = 10;
        public const double DeviceFreshMinutes = 15;
        // From glance.json (lib/glance-view.mjs), or worked out from combined.json when that file is missing.
        public string Headline, HeadEngine, Used, Resets, BarText, RunningTitle, RunningSummary, UpdatedText;
        public string HeadTone = "unknown";
        public double? Fraction, Ring;
        public List<LimitRow> Limits = new List<LimitRow>();
        public List<SessionRow> Sessions = new List<SessionRow>();
        public FlagRow Flag;
        // The tray icon, as lib/glance-view.mjs decided it (glance.json "icon"). Without one (no glance.json, an older
        // one, or the combined.json fallback) nothing is known: the stale shape and Unknown, never Off.
        public string IconState = "stale", IconText = "Unknown", IconTip = "Unknown", StaleText, StaleTip;
        public double? IconFraction, StaleFraction;
        // No limit was ever read: the head line says so and has no bar.
        public bool Unread;
        public const string NotRead = "Not read yet", NoLimit = "No limit read yet";
        // Claude Code reads signed out (glance.json "signIn", lib/glance-view.mjs). On this computer the panel offers its
        // button, which runs scripts/claude-sign-in.mjs. SignInMessage is that script's line from sign-in.json while it
        // runs, or how a recent one failed.
        public bool HasSignIn, SignInHere, SigningIn;
        public string SignInText = "", SignInButton = "Sign in to Claude", SignInRunning = "Signing in\u2026", SignInMessage;
        // A failed sign-in's line stays this long, unless a later tick finds Claude signed in.
        public const double SignInShownMinutes = 15;
        // Read only from combined.json, the fallback.
        public string Sentence, Menu;
        public DateTime? Updated;
        // When to read again sooner than usual: a provider that is set up has not been read yet (scripts/first-reading.mjs).
        public DateTime? RetryAt;
        public string Notice;
        public bool Refreshing;
        public DateTime Now = DateTime.UtcNow;

        // A snapshot time ahead of the clock by more than this is not trusted to be current.
        public const double FutureSlackMinutes = 5;
        // Older than a snapshot may be, with no time, or with a time well ahead of the clock.
        public bool Old
        {
            get
            {
                if (!Updated.HasValue) return true;
                double age = (Now - Updated.Value).TotalMinutes;
                return age > DeviceFreshMinutes || age < -FutureSlackMinutes;
            }
        }
        public bool Empty { get { return Headline == null && Limits.Count == 0; } }

        // The icon to draw now: as stored, or its stored stale form once glance.json is older than a snapshot may be.
        public string ShownIcon { get { return Old && StaleText != null ? "stale" : IconState; } }
        public double? ShownFraction { get { return Old && StaleText != null ? StaleFraction : IconFraction; } }
        public string ShownTip { get { return Notice != null && Notice.StartsWith("Collecting", StringComparison.Ordinal) && IconTip == "Unknown" ? NoLimit : Old && StaleText != null ? StaleTip : IconTip; } }

        public static DateTime? Date(object value)
        {
            DateTime at;
            var text = value as string;
            if (text != null && DateTime.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out at)) return at;
            return null;
        }

        static double? Number(object value)
        {
            if (!(value is double || value is int || value is decimal || value is long)) return null;
            double number = Convert.ToDouble(value, CultureInfo.InvariantCulture);
            return Double.IsNaN(number) || Double.IsInfinity(number) || number < 0 ? (double?)null : number;
        }

        static double? Share(object value)
        {
            double? number = Number(value);
            return number.HasValue && number.Value <= 1 ? number : null;
        }

        public static object Get(Dictionary<string, object> row, string key)
        {
            object value;
            return row != null && row.TryGetValue(key, out value) ? value : null;
        }

        static IEnumerable<Dictionary<string, object>> Rows(object value)
        {
            return (value as IList ?? new object[0]).OfType<Dictionary<string, object>>();
        }

        static string Whole(double value)
        {
            return value.ToString("0", CultureInfo.InvariantCulture);
        }

        // Keep this pure rule in sync with lib/glance-limits.mjs and the Mac app.
        public static double? LimitRemaining(Dictionary<string, object> row, DateTime now)
        {
            object stale = Get(row, "stale");
            if (!(stale is bool) || (bool)stale) return null;
            double? remaining = Number(Get(row, "remaining"));
            if (!remaining.HasValue || remaining.Value > 100) return null;
            DateTime? checkedAt = Date(Get(row, "checkedAt"));
            if (!checkedAt.HasValue || now < checkedAt.Value || (now - checkedAt.Value).TotalMinutes >= ReadingFreshMinutes) return null;
            DateTime? reset = Date(Get(row, "resetsAt"));
            if (reset.HasValue && reset.Value <= now) return null;
            return remaining;
        }

        // glance.json: drawn as it is.
        public static PanelState ParseGlance(Dictionary<string, object> json, DateTime now)
        {
            var state = new PanelState { Now = now, Updated = Date(Get(json, "updatedAt")), UpdatedText = Get(json, "updated") as string, RetryAt = Date(Get(json, "retryAt")) };
            // Nothing read yet: the first-run notice, the same as with no snapshot at all.
            object collecting = Get(json, "collecting");
            if (collecting is bool && (bool)collecting) state.Notice = "Collecting the first reading\u2026";
            var bar = Get(json, "bar") as Dictionary<string, object>;
            state.Ring = Share(Get(bar, "ring"));
            object show = Get(bar, "showPercent");
            state.BarText = show is bool && (bool)show ? Get(bar, "text") as string : null;
            var head = Get(json, "headline") as Dictionary<string, object>;
            state.Headline = Get(head, "text") as string;
            state.HeadTone = Get(head, "tone") as string ?? "unknown";
            state.HeadEngine = Get(head, "engine") as string;
            state.Used = Get(head, "used") as string;
            state.Resets = Get(head, "resets") as string;
            state.Fraction = Share(Get(head, "fraction"));
            object unread = Get(head, "unread");
            state.Unread = unread is bool && (bool)unread;
            foreach (var row in Rows(Get(json, "limits")))
            {
                state.Limits.Add(new LimitRow
                {
                    Engine = Get(row, "engine") as string ?? "",
                    Name = Get(row, "name") as string ?? "Unknown",
                    Fraction = Share(Get(row, "fraction")),
                    Percent = Get(row, "percent") as string ?? "Unknown",
                    Resets = Get(row, "resets") as string,
                    Tone = Get(row, "tone") as string ?? "muted",
                    AsOf = Get(row, "asOf") as string,
                });
            }
            var running = Get(json, "running") as Dictionary<string, object>;
            if (running != null)
            {
                state.RunningTitle = Get(running, "title") as string;
                state.RunningSummary = Get(running, "summary") as string;
                foreach (var row in Rows(Get(running, "sessions")))
                {
                    state.Sessions.Add(new SessionRow
                    {
                        Title = Get(row, "title") as string ?? "Unknown",
                        Machine = Get(row, "machine") as string ?? "",
                        Rate = Get(row, "rate") as string ?? "Unknown",
                    });
                }
            }
            var flag = Get(json, "flag") as Dictionary<string, object>;
            var flagText = Get(flag, "text") as string;
            if (flagText != null)
            {
                double? count = Number(Get(flag, "count"));
                state.Flag = new FlagRow { Count = count.HasValue ? (int)count.Value : 1, Subject = Get(flag, "subject") as string, Text = flagText };
            }
            var icon = Get(json, "icon") as Dictionary<string, object>;
            string shape = Get(icon, "state") as string;
            if (Array.IndexOf(Mark.States, shape) >= 0)
            {
                state.IconState = shape;
                state.IconFraction = Share(Get(icon, "fraction"));
                state.IconText = Get(icon, "text") as string ?? "Unknown";
                state.IconTip = Get(icon, "tip") as string ?? state.IconText;
                var stale = Get(icon, "stale") as Dictionary<string, object>;
                state.StaleText = Get(stale, "text") as string;
                state.StaleTip = Get(stale, "tip") as string ?? state.StaleText;
                state.StaleFraction = Share(Get(stale, "fraction"));
            }
            var sign = Get(json, "signIn") as Dictionary<string, object>;
            var signText = Get(sign, "text") as string;
            if (signText != null)
            {
                object here = Get(sign, "here");
                state.HasSignIn = true;
                state.SignInHere = here is bool && (bool)here;
                state.SignInText = signText;
                state.SignInButton = Get(sign, "button") as string ?? state.SignInButton;
                state.SignInRunning = Get(sign, "running") as string ?? state.SignInRunning;
            }
            return state;
        }

        // sign-in.json (scripts/claude-sign-in.mjs) and whether the panel's sign-in is running now.
        public void ApplySignIn(Dictionary<string, object> status, bool running)
        {
            SigningIn = running;
            if (running && !HasSignIn) { HasSignIn = true; SignInHere = true; }
            var message = Get(status, "message") as string;
            DateTime? at = Date(Get(status, "updatedAt"));
            if (message == null || !at.HasValue) return;
            double age = (Now - at.Value).TotalMinutes;
            bool recent = age < SignInShownMinutes && age > -FutureSlackMinutes;
            if (running || (recent && (Get(status, "state") as string) == "failed")) SignInMessage = message;
        }

        // combined.json, when glance.json is missing: the forecast and the limit rows, no sessions or flag.
        public static PanelState Parse(Dictionary<string, object> json, DateTime now)
        {
            var state = new PanelState { Now = now, Updated = Date(Get(json, "generatedAt")) };
            var glance = Get(json, "glance") as Dictionary<string, object>;
            if (glance == null) { state.Notice = "Collecting the first reading…"; return state; }
            object never = Get(glance, "unread");
            if (never is bool && (bool)never && Get(glance, "title") as string == NoLimit) { state.Unread = true; state.Used = state.IconTip = NoLimit; state.IconText = NotRead; }
            var engines = new List<EngineRow>();
            var forecast = Get(glance, "forecast") as Dictionary<string, object>;
            if (forecast != null)
            {
                state.Sentence = Get(forecast, "sentence") as string;
                state.Menu = Get(forecast, "menu") as string;
                string scarce = Get(Get(forecast, "scarce") as Dictionary<string, object>, "engine") as string;
                foreach (var row in Rows(Get(forecast, "engines")))
                {
                    double? remaining = Number(Get(row, "remaining"));
                    engines.Add(new EngineRow
                    {
                        Id = Get(row, "engine") as string ?? "",
                        Name = Get(row, "name") as string ?? "Unknown",
                        Status = Get(row, "status") as string ?? "unknown",
                        Headline = Get(row, "headline") as string,
                        Window = Get(row, "window") as string,
                        Resets = Get(row, "resets") as string,
                        Remaining = remaining.HasValue && remaining.Value <= 100 ? remaining : null,
                    });
                }
                var lead = engines.FirstOrDefault(engine => engine.Id == scarce);
                // The stored words only. A combined.json from before they were stored reads Unknown.
                if (lead != null)
                {
                    state.Headline = lead.Headline ?? "Unknown";
                    state.Resets = lead.Resets;
                    state.HeadTone = lead.Status;
                    state.HeadEngine = lead.Id;
                }
                else state.Headline = Get(forecast, "asOf") is string ? state.Sentence : "Unknown";
            }
            var head = engines.FirstOrDefault(engine => engine.Id == state.HeadEngine);
            bool placed = false;
            foreach (var row in Rows(Get(glance, "limits")))
            {
                string provider = Get(row, "provider") as string ?? "", window = Get(row, "window") as string ?? "";
                if (window.Length == 0 || Get(row, "absent") is string) continue;
                double? left = LimitRemaining(row, now);
                double? used = left.HasValue ? Math.Round(100 - left.Value, MidpointRounding.AwayFromZero) : (double?)null;
                if (head != null && !placed && provider == head.Id && window == head.Window)
                {
                    placed = true;
                    state.Fraction = state.Ring = used.HasValue ? used.Value / 100 : (double?)null;
                    if (used.HasValue && (head.Status == "out" || head.Status == "runs-out")) state.BarText = Whole(used.Value) + "%";
                    continue;
                }
                string name = engines.Where(engine => engine.Id == provider).Select(engine => engine.Name).FirstOrDefault() ?? Get(row, "name") as string ?? "Unknown";
                object spent = Get(row, "spent"), low = Get(row, "low"), rowUnread = Get(row, "unread");
                state.Limits.Add(new LimitRow
                {
                    Engine = provider,
                    Name = name + " " + window,
                    Fraction = used.HasValue ? used.Value / 100 : (double?)null,
                    Percent = used.HasValue ? Whole(used.Value) + "%" : rowUnread is bool && (bool)rowUnread ? NotRead : "Unknown",
                    Tone = !used.HasValue ? "muted" : spent is bool && (bool)spent ? "out" : low is bool && (bool)low ? "low" : "normal",
                });
            }
            return state;
        }
    }

    static class Format
    {
        public static string Span(TimeSpan span)
        {
            int minutes = (int)Math.Round(Math.Max(0, span.TotalMinutes), MidpointRounding.AwayFromZero);
            if (minutes < 60) return minutes + "m";
            int hours = minutes / 60;
            if (hours < 48) return hours + "h " + (minutes % 60) + "m";
            return (hours / 24) + "d " + (hours % 24) + "h";
        }

        public static string Age(TimeSpan age)
        {
            return Span(age) + " ago";
        }
    }

    sealed class Palette
    {
        public bool Dark;
        public Color Background, Surface, Footer, Button, Text, Muted, Track, Claude, Codex, Warning, Error, Hairline;

        public static Palette Of(bool dark)
        {
            Func<int, Color> hex = value => Color.FromArgb(value >> 16 & 255, value >> 8 & 255, value & 255);
            return dark
                ? new Palette { Dark = true, Background = hex(0x1c1d1b), Surface = hex(0x272825), Footer = hex(0x171816), Button = hex(0x2f302d), Text = hex(0xf0eee8), Muted = hex(0xb3b7ac), Track = hex(0x3b3e37),
                    Claude = hex(0xcb7550), Codex = hex(0x4f95cf), Warning = hex(0xe2b866), Error = hex(0xe58a80), Hairline = Color.FromArgb(20, 255, 255, 255) }
                : new Palette { Background = hex(0xedeae5), Surface = hex(0xf4f1ec), Footer = hex(0xe5e2dc), Button = hex(0xfbfaf8), Text = hex(0x292d28), Muted = hex(0x5b6056), Track = hex(0xdadbd3),
                    Claude = hex(0xb5633c), Codex = hex(0x2e6e9e), Warning = hex(0x94620f), Error = hex(0xa23b32), Hairline = Color.FromArgb(20, 0, 0, 0) };
        }

        public Color Provider(string name) { return name == "claude" ? Claude : name == "codex" ? Codex : Muted; }

        public static bool SystemDark()
        {
            try
            {
                using (var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                    return key != null && Convert.ToInt32(key.GetValue("AppsUseLightTheme", 1)) == 0;
            }
            catch { return false; }
        }
    }

    // The Refractor, from one geometry (lib/glance-icon.mjs), the same as Mark in glance/mac/Glance.swift.
    // The tube is the share of the Claude weekly limit used, filling from the eyepiece to the lens. The star it points
    // at is the state, decided once by lib/glance-view.mjs: a dot on pace, a bar over pace, a hollow dot when stale,
    // nothing when off. The tray always uses the accent variant. test/glance-icon.test.mjs checks these numbers.
    static class Mark
    {
        public static readonly string[] States = { "on-pace", "over-pace", "stale", "off" };
        public const float TrackAlpha = 0.28f;
        public const float StaleAlpha = 0.45f;
        public const double MinFill = 0.04;
        public const int AccentDark = 0xd97f57;
        public const int AccentLight = 0xb5562c;

        static Color Hex(int value) { return Color.FromArgb(value >> 16 & 255, value >> 8 & 255, value & 255); }
        static Color Alpha(Color color, float alpha) { return Color.FromArgb((int)Math.Round(255 * alpha, MidpointRounding.AwayFromZero), color); }

        // The mark in a square of side m, origin top left, y down: ax, ay, run, tw, e, ew, px, py, k, lw, sx, sy, dot,
        // barW, barH, ringR, ringW. Sizes 16, 18 and 32 are set by hand; every other size is the 18 row times m/18.
        static readonly float[] Snapped16 = { 1.5f, 10.5f, 9, 3.5f, 1, 2, 6.5f, 10.5f, 2, 1.5f, 13, 3, 2, 2, 6, 1.5f, 1 };
        static readonly float[] Snapped18 = { 2.5f, 12, 10, 4, 1.5f, 2, 7.5f, 12, 2.5f, 1.5f, 15, 4, 2, 2, 6, 1.5f, 1 };
        static readonly float[] Snapped32 = { 3, 21, 20, 7, 2, 4, 13, 21, 4.5f, 3, 27, 6, 3, 4, 10, 2.25f, 1.5f };
        public static float[] Geometry(int side)
        {
            if (side == 16) return Snapped16;
            if (side == 18) return Snapped18;
            if (side == 32) return Snapped32;
            return Array.ConvertAll(Snapped18, v => v * side / 18f);
        }

        // The tray icon at `side` pixels (16 at 100%, 32 at 200%), for a light or dark taskbar.
        // Order: track, fill, eyepiece, legs, star.
        public static void Draw(Graphics g, int side, string state, double? fraction, bool light)
        {
            float[] v = Geometry(side);
            float ax = v[0], ay = v[1], run = v[2], tw = v[3], e = v[4], ew = v[5], px = v[6], py = v[7], k = v[8], lw = v[9];
            float sx = v[10], sy = v[11], dot = v[12], barW = v[13], barH = v[14], ringR = v[15], ringW = v[16];
            Color ink = light ? Color.Black : Color.White, accent = Hex(light ? AccentLight : AccentDark);
            Line(g, ax, ay, ax + run, ay - run / 2, tw, Alpha(ink, TrackAlpha), false);
            if (state != "off" && fraction.HasValue && fraction.Value > 0)
            {
                float f = (float)Math.Min(1, Math.Max(MinFill, fraction.Value));
                Line(g, ax, ay, ax + run * f, ay - run * f / 2, tw, state == "stale" ? Alpha(ink, StaleAlpha) : accent, false);
            }
            Line(g, ax - e, ay + e / 2, ax + e / 4, ay - e / 8, ew, ink, false);
            Line(g, px, py, px - k, py + 2 * k, lw, ink, true);
            Line(g, px, py, px + k, py + 2 * k, lw, ink, true);
            if (state == "on-pace") using (var brush = new SolidBrush(accent)) g.FillEllipse(brush, sx - dot, sy - dot, 2 * dot, 2 * dot);
            else if (state == "over-pace") using (var brush = new SolidBrush(accent)) using (var bar = Rounded(new RectangleF(sx - barW / 2, sy - barH / 2, barW, barH), barW / 4)) g.FillPath(brush, bar);
            else if (state == "stale") using (var hollow = new Pen(Alpha(ink, StaleAlpha), ringW)) g.DrawEllipse(hollow, sx - ringR, sy - ringR, 2 * ringR, 2 * ringR);
        }

        static void Line(Graphics g, float x1, float y1, float x2, float y2, float width, Color color, bool round)
        {
            using (var pen = new Pen(color, width))
            {
                pen.StartCap = pen.EndCap = round ? LineCap.Round : LineCap.Flat;
                g.DrawLine(pen, x1, y1, x2, y2);
            }
        }

        // A rectangle with all four corners rounded by `radius`.
        static GraphicsPath Rounded(RectangleF r, float radius)
        {
            var path = new GraphicsPath();
            float d = 2 * radius;
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    static class Painter
    {
        public const int Width = 360;
        const int Pad = 16, Inner = 12, Row = 26, Gap = 10, FooterHeight = 60;
        // Text size, 1 by default. `--render` and `--layout` take `--text-scale` to check that every row still fits with
        // larger text: no text is drawn into a box narrower than it.
        public static float TextScale = 1;
        // Where each named part was drawn, while `--layout` asks (test/panel-layout.test.mjs). Null otherwise.
        public static Dictionary<string, RectangleF> Frames;
        static void Place(string name, RectangleF box) { if (Frames != null) Frames[name] = box; }

        static GraphicsPath Rounded(RectangleF r, float radius)
        {
            var path = new GraphicsPath();
            float d = Math.Min(radius * 2, Math.Min(r.Width, r.Height));
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        static void Box(Graphics g, Color fill, Color line, RectangleF r, float radius)
        {
            using (var path = Rounded(r, radius))
            using (var brush = new SolidBrush(fill))
            using (var pen = new Pen(line))
            {
                g.FillPath(brush, path);
                g.DrawPath(pen, path);
            }
        }

        static void Bar(Graphics g, Palette p, RectangleF track, double? fraction, Color color)
        {
            using (var path = Rounded(track, track.Height / 2)) using (var brush = new SolidBrush(p.Track)) g.FillPath(brush, path);
            if (!fraction.HasValue || fraction.Value <= 0) return;
            var fill = new RectangleF(track.X, track.Y, Math.Max(track.Height, track.Width * (float)Math.Min(1, fraction.Value)), track.Height);
            using (var path = Rounded(fill, track.Height / 2)) using (var brush = new SolidBrush(color)) g.FillPath(brush, path);
        }

        // GDI+ text, so it follows the DPI and render scale transforms (TextRenderer ignores them).
        static void Text(Graphics g, string text, Font font, Color color, float x, float y)
        {
            using (var brush = new SolidBrush(color)) g.DrawString(text, font, brush, x, y, StringFormat.GenericTypographic);
        }

        // One line, cut with an ellipsis when it does not fit.
        static void Line(Graphics g, string text, Font font, Color color, RectangleF box, StringAlignment align)
        {
            using (var format = new StringFormat(StringFormat.GenericTypographic))
            using (var brush = new SolidBrush(color))
            {
                format.FormatFlags |= StringFormatFlags.NoWrap;
                format.Trimming = StringTrimming.EllipsisCharacter;
                format.Alignment = align;
                g.DrawString(text, font, brush, box, format);
            }
        }

        static float Measure(Graphics g, string text, Font font)
        {
            return g.MeasureString(text, font, PointF.Empty, StringFormat.GenericTypographic).Width;
        }

        // Words in two weights wrapped to a width, for the flag's subject in bold and then its text. Returns the height.
        static float Flow(Graphics g, List<Tuple<string, Font>> words, Color color, float x, float y, float width, float lineHeight, bool draw)
        {
            if (words.Count == 0) return 0;
            float space = Measure(g, "a b", words[words.Count - 1].Item2) - Measure(g, "ab", words[words.Count - 1].Item2);
            float cx = 0, cy = 0;
            foreach (var word in words)
            {
                float w = Measure(g, word.Item1, word.Item2);
                if (cx > 0 && cx + w > width) { cx = 0; cy += lineHeight; }
                if (draw) Text(g, word.Item1, word.Item2, color, x + cx, y + cy);
                cx += w + space;
            }
            return cy + lineHeight;
        }

        // Signed out: what to do, and on this computer the Sign in to Claude button, disabled while a sign-in runs. Returns the new y.
        static float SignIn(Graphics g, PanelState s, Palette p, bool draw, List<Tuple<RectangleF, string>> hits, Font body, Font small, StringFormat wrap, float left, float right, float y)
        {
            if (!s.HasSignIn) return y;
            string line = s.SignInMessage ?? s.SignInText;
            if (line.Length > 0)
            {
                float h = (float)Math.Ceiling(g.MeasureString(line, small, (int)(right - left), wrap).Height);
                if (draw) using (var brush = new SolidBrush(p.Muted)) g.DrawString(line, small, brush, new RectangleF(left, y, right - left, h + 2), wrap);
                y += h + 8;
            }
            if (s.SignInHere || s.SigningIn)
            {
                string label = s.SigningIn ? s.SignInRunning : s.SignInButton;
                var button = new RectangleF(left, y, Measure(g, label, body) + 26, 30);
                if (hits != null && !s.SigningIn) hits.Add(Tuple.Create(button, "signin"));
                if (draw)
                {
                    Box(g, p.Button, p.Hairline, button, 4);
                    Text(g, label, body, s.SigningIn ? p.Muted : p.Text, button.X + 13, button.Y + 7);
                }
                y += 30;
            }
            return y + 14;
        }

        public static int Paint(Graphics g, PanelState s, Palette p, bool draw, List<Tuple<RectangleF, string>> hits)
        {
            using (var body = new Font("Segoe UI", 13 * TextScale, GraphicsUnit.Pixel))
            using (var strong = new Font("Segoe UI Semibold", 13 * TextScale, GraphicsUnit.Pixel))
            using (var title = new Font("Segoe UI Semibold", 15 * TextScale, GraphicsUnit.Pixel))
            using (var small = new Font("Segoe UI", 12 * TextScale, GraphicsUnit.Pixel))
            using (var smallStrong = new Font("Segoe UI Semibold", 12 * TextScale, GraphicsUnit.Pixel))
            using (var badgeFont = new Font("Segoe UI Semibold", 10.5f * TextScale, GraphicsUnit.Pixel))
            using (var wrap = new StringFormat(StringFormat.GenericTypographic))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                if (draw) g.Clear(p.Background);
                if (hits != null) hits.Clear();
                float left = Pad, right = Width - Pad, y = Pad;
                // An old glance stays readable but dimmed, under the "Updated … ago" warning.
                Func<Color, Color> fade = shade => Color.FromArgb(s.Old ? 150 : 255, shade);

                if (s.Notice != null || s.Empty)
                {
                    string notice = s.Notice ?? "Collecting the first reading…";
                    float h = Inner * 2 + 18;
                    if (draw) { Box(g, p.Surface, p.Hairline, new RectangleF(left, y, right - left, h), 6); Text(g, notice, body, p.Muted, left + Inner, y + Inner); }
                    y += h + Gap;
                    y = SignIn(g, s, p, draw, hits, body, small, wrap, left, right, y);
                }
                else
                {
                    // The forecast for the scarcer limit, with its share used and its reset.
                    string headline = s.Headline ?? "Unknown";
                    float headHeight = (float)Math.Ceiling(g.MeasureString(headline, title, (int)(right - left), wrap).Height);
                    if (draw) using (var brush = new SolidBrush(fade(p.Text))) g.DrawString(headline, title, brush, new RectangleF(left, y, right - left, headHeight + 2), wrap);
                    Place("headline", new RectangleF(left, y, right - left, headHeight));
                    y += headHeight + 5;
                    // The share used and the reset share a line when both fit. Otherwise the reset goes under it.
                    {
                        float line = (float)Math.Ceiling(small.GetHeight(g)), usedWidth = s.Used == null ? 0 : Measure(g, s.Used, small);
                        float resetsWidth = s.Resets == null ? 0 : Measure(g, s.Resets, small) + 1;
                        float usedHeight = s.Used == null ? line : (float)Math.Ceiling(g.MeasureString(s.Used, small, (int)(right - left), wrap).Height);
                        bool together = usedWidth + 8 + resetsWidth <= right - left;
                        var usedBox = new RectangleF(left, y, Math.Min(usedWidth, right - left), usedHeight);
                        var resetsBox = together ? new RectangleF(right - resetsWidth, y, resetsWidth, line) : new RectangleF(left, y + usedHeight + 2, Math.Min(resetsWidth, right - left), line);
                        if (draw)
                        {
                            if (s.Used != null) using (var brush = new SolidBrush(fade(p.Muted))) g.DrawString(s.Used, small, brush, new RectangleF(left, y, right - left, usedHeight + 2), wrap);
                            if (s.Resets != null) Line(g, s.Resets, small, fade(p.Muted), resetsBox, StringAlignment.Near);
                        }
                        if (s.Used != null) Place("used", usedBox);
                        if (s.Resets != null) Place("resets", resetsBox);
                        y = Math.Max(usedBox.Bottom, s.Resets != null ? resetsBox.Bottom : 0) + 6;
                    }
                    var engine = new EngineRow { Id = s.HeadEngine ?? "", Status = s.HeadTone };
                    Color tone = s.Old ? p.Muted : engine.Status == "out" ? p.Error : engine.Status == "runs-out" ? p.Warning : p.Provider(engine.Id);
                    if (!s.Unread || s.Fraction.HasValue)
                    {
                        var headBar = new RectangleF(left, y, right - left, 6);
                        if (draw) Bar(g, p, headBar, s.Fraction, tone);
                        Place("head.bar", headBar);
                        y += 6;
                    }
                    y += 14;
                    y = SignIn(g, s, p, draw, hits, body, small, wrap, left, right, y);

                    // Every other limit window, any engine. The value and reset columns are as wide as their longest text, so they
                    // line up and are never cut. The name gives way first (cut with an ellipsis), then the bar shrinks. When even
                    // that does not fit (long values or large text), each limit takes two lines: its name and bar, then its value
                    // and reset. An old reading adds a line saying when it was read.
                    if (s.Limits.Count > 0)
                    {
                        float cx = left + Inner, cr = right - Inner, line = (float)Math.Max(Row * TextScale, Math.Ceiling(body.GetHeight(g)) + 8);
                        float note = (float)Math.Ceiling(small.GetHeight(g)) + 2;
                        float valueWidth = s.Limits.Max(row => Measure(g, row.Percent, body)) + 1;
                        float resetsWidth = s.Limits.Max(row => row.Resets == null ? 0 : Measure(g, row.Resets, small) + 1);
                        float resetsRoom = resetsWidth > 0 ? resetsWidth + 10 : 0;
                        const float NameMin = 64, BarMin = 16, BarMax = 56;
                        float barWidth = Math.Min(BarMax, cr - (cx + 15) - NameMin - 8 - 10 - valueWidth - resetsRoom);
                        bool oneLine = barWidth >= BarMin;
                        if (!oneLine) barWidth = Math.Max(BarMin, Math.Min(BarMax, (cr - cx - 15) / 4));
                        float h = 16;
                        foreach (var row in s.Limits) h += line * (oneLine ? 1 : 2) + (row.AsOf != null ? note : 0);
                        if (draw) Box(g, p.Surface, p.Hairline, new RectangleF(left, y, right - left, h), 6);
                        float rowTop = y + 8;
                        for (int index = 0; index < s.Limits.Count; index++)
                        {
                            var row = s.Limits[index];
                            float mid = rowTop + line / 2f, top = rowTop;
                            Color color = p.Provider(row.Engine);
                            Color figure = row.Tone == "out" ? p.Error : row.Tone == "low" ? p.Warning : row.Tone == "muted" ? p.Muted : p.Text;
                            float barX = oneLine ? cr - resetsRoom - valueWidth - 10 - barWidth : cr - barWidth;
                            var nameBox = new RectangleF(cx + 15, mid - line / 2f + 4, barX - 8 - cx - 15, line - 8);
                            var barBox = new RectangleF(barX, mid - 2, barWidth, 4);
                            RectangleF valueBox, resetsBox;
                            if (oneLine)
                            {
                                valueBox = new RectangleF(cr - resetsRoom - valueWidth, nameBox.Y, valueWidth, nameBox.Height);
                                resetsBox = new RectangleF(cr - resetsWidth, nameBox.Y, resetsWidth, nameBox.Height);
                            }
                            else
                            {
                                rowTop += line;
                                float valueOwn = Measure(g, row.Percent, body) + 1, resetsOwn = row.Resets == null ? 0 : Measure(g, row.Resets, small) + 1;
                                valueBox = new RectangleF(cx + 15, rowTop + 4, Math.Min(valueOwn, cr - cx - 15), line - 8);
                                resetsBox = new RectangleF(Math.Max(valueBox.Right + 10, cr - resetsOwn), rowTop + 4, Math.Max(0, Math.Min(resetsOwn, cr - valueBox.Right - 10)), line - 8);
                            }
                            rowTop += line;
                            if (draw)
                            {
                                using (var dot = new SolidBrush(fade(color))) g.FillEllipse(dot, cx, mid - 3.5f, 7, 7);
                                Line(g, row.Name, body, fade(p.Text), nameBox, StringAlignment.Near);
                                if (!row.Counted) Bar(g, p, barBox, row.Fraction, fade(color));
                                Line(g, row.Percent, body, fade(figure), valueBox, oneLine ? StringAlignment.Far : StringAlignment.Near);
                                if (row.Resets != null) Line(g, row.Resets, small, fade(p.Muted), resetsBox, StringAlignment.Far);
                            }
                            Place("limit." + index + ".name", nameBox);
                            Place("limit." + index + ".bar", barBox);
                            Place("limit." + index + ".value", valueBox);
                            if (row.Resets != null) Place("limit." + index + ".resets", resetsBox);
                            if (row.AsOf != null)
                            {
                                var asOfBox = new RectangleF(cx + 15, rowTop - 2, cr - cx - 15, note);
                                if (draw) Line(g, row.AsOf, small, fade(p.Muted), asOfBox, StringAlignment.Near);
                                Place("limit." + index + ".asOf", new RectangleF(asOfBox.X, asOfBox.Y, Math.Min(Measure(g, row.AsOf, small) + 1, asOfBox.Width), asOfBox.Height));
                                rowTop += note;
                            }
                            if (hits != null) hits.Add(Tuple.Create(new RectangleF(cx, top, cr - cx, rowTop - top), "tip:" + row.Label));
                        }
                        y += h + Gap;
                    }

                    // What is running across computers, fastest first.
                    if (s.RunningTitle != null)
                    {
                        float cx = left + Inner, cr = right - Inner, line = (float)Math.Max(Row * TextScale, Math.Ceiling(body.GetHeight(g)) + 8);
                        float head = (float)Math.Ceiling(small.GetHeight(g)) + 4;
                        string summary = s.RunningSummary ?? "";
                        float titleWidth0 = Measure(g, s.RunningTitle, smallStrong) + 1, summaryWidth = Measure(g, summary, small) + 1;
                        // The summary sits at the right of the title when both fit, else on the line under it.
                        bool together = titleWidth0 + 8 + summaryWidth <= cr - cx;
                        float runHead = together ? head : head * 2;
                        float h = 10 + runHead + line * s.Sessions.Count + 6;
                        var titleHead = new RectangleF(cx, y + 10, Math.Min(titleWidth0, cr - cx), head - 4);
                        var summaryHead = together ? new RectangleF(cr - summaryWidth, y + 10, summaryWidth, head - 4) : new RectangleF(cx, y + 10 + head, Math.Min(summaryWidth, cr - cx), head - 4);
                        if (draw)
                        {
                            Box(g, p.Surface, p.Hairline, new RectangleF(left, y, right - left, h), 6);
                            Line(g, s.RunningTitle, smallStrong, fade(p.Muted), titleHead, StringAlignment.Near);
                            Line(g, summary, small, fade(p.Muted), summaryHead, StringAlignment.Near);
                        }
                        Place("running.title", titleHead);
                        Place("running.summary", summaryHead);
                        float rowTop = y + 10 + runHead;
                        int sessionIndex = 0;
                        foreach (var session in s.Sessions)
                        {
                            float mid = rowTop + line / 2f;
                            float rateWidth = Measure(g, session.Rate, body);
                            float room = cr - rateWidth - 12 - cx;
                            float machineWidth = Math.Min(Measure(g, session.Machine, small) + 2, room * 0.4f);
                            float fullTitle = Measure(g, session.Title, body) + 2;
                            float titleWidth = Math.Min(fullTitle, room - machineWidth - 6);
                            var titleBox = new RectangleF(cx, mid - (line - 8) / 2, titleWidth, line - 8);
                            if (draw)
                            {
                                Line(g, session.Title, body, fade(p.Text), titleBox, StringAlignment.Near);
                                Line(g, session.Machine, small, fade(p.Muted), new RectangleF(cx + titleWidth + 6, mid - (line - 8) / 2 + 1, machineWidth, line - 8), StringAlignment.Near);
                                Text(g, session.Rate, body, fade(p.Text), cr - rateWidth, mid - (line - 8) / 2);
                            }
                            if (hits != null && fullTitle > titleWidth) hits.Add(Tuple.Create(titleBox, "tip:" + session.Title));
                            Place("session." + sessionIndex + ".title", titleBox);
                            Place("session." + sessionIndex + ".rate", new RectangleF(cr - rateWidth, mid - (line - 8) / 2, rateWidth, line - 8));
                            sessionIndex++;
                            rowTop += line;
                        }
                        y += h + Gap;
                    }

                    // One flag: the count of flags, then the top one.
                    if (s.Flag != null)
                    {
                        var words = new List<Tuple<string, Font>>();
                        if (s.Flag.Subject != null) foreach (var word in s.Flag.Subject.Split(' ').Where(part => part.Length > 0)) words.Add(Tuple.Create(word, strong));
                        foreach (var word in s.Flag.Text.Split(' ').Where(part => part.Length > 0)) words.Add(Tuple.Create(word, body));
                        float tx = left + Inner + 18 + 10, width = right - Inner - tx;
                        float h = 10 + Math.Max(18, Flow(g, words, p.Text, tx, 0, width, 18, false)) + 10;
                        if (draw)
                        {
                            Box(g, p.Surface, p.Hairline, new RectangleF(left, y, right - left, h), 6);
                            var badge = new RectangleF(left + Inner, y + 10, 18, 18);
                            using (var path = Rounded(badge, 4)) using (var brush = new SolidBrush(fade(p.Warning))) g.FillPath(brush, path);
                            string count = s.Flag.Count.ToString(CultureInfo.InvariantCulture);
                            Text(g, count, badgeFont, p.Dark ? Color.FromArgb(42, 36, 22) : Color.White, badge.X + (18 - Measure(g, count, badgeFont)) / 2, badge.Y + 3);
                            Flow(g, words, fade(p.Text), tx, y + 10, width, 18, true);
                        }
                        y += h + Gap;
                    }
                }

                // The footer band: Open dashboard, Refresh (every source read again now) and when the data was made.
                y += 2;
                float buttonHeight = (float)Math.Max(30, Math.Ceiling(body.GetHeight(g)) + 12), textTop = (buttonHeight - body.GetHeight(g)) / 2;
                var open = new RectangleF(left, y + 15, Measure(g, "Open dashboard", body) + 26, buttonHeight);
                var refresh = new RectangleF(open.Right + 8, y + 15, Measure(g, "Refresh", body) + 26, buttonHeight);
                string status = s.Refreshing ? "Refreshing…" : s.Old && s.Updated.HasValue ? "Updated " + Format.Age(s.Now - s.Updated.Value) : s.UpdatedText;
                float statusWidth = status == null ? 0 : Measure(g, status, small) + 1, statusHeight = (float)Math.Ceiling(small.GetHeight(g));
                // The time sits at the right of the buttons when it fits, else on its own line under them.
                bool beside = refresh.Right + 12 + statusWidth <= right;
                var statusBox = beside ? new RectangleF(right - statusWidth, open.Y + (buttonHeight - statusHeight) / 2, statusWidth, statusHeight)
                    : new RectangleF(left, open.Bottom + 8, Math.Min(statusWidth, right - left), statusHeight);
                float footerHeight = beside ? Math.Max(FooterHeight, buttonHeight + 30) : buttonHeight + 30 + statusHeight + 8;
                if (hits != null) { hits.Add(Tuple.Create(open, "dashboard")); if (!s.Refreshing) hits.Add(Tuple.Create(refresh, "refresh")); }
                Place("footer.open", open);
                Place("footer.refresh", refresh);
                if (status != null) Place("footer.updated", statusBox);
                if (draw)
                {
                    using (var brush = new SolidBrush(p.Footer)) g.FillRectangle(brush, new RectangleF(0, y, Width, footerHeight));
                    using (var pen = new Pen(p.Hairline)) g.DrawLine(pen, 0, y, Width, y);
                    Box(g, p.Button, p.Hairline, open, 4);
                    Text(g, "Open dashboard", body, p.Text, open.X + 13, open.Y + textTop);
                    Box(g, p.Button, p.Hairline, refresh, 4);
                    Text(g, "Refresh", body, s.Refreshing ? p.Muted : p.Text, refresh.X + 13, refresh.Y + textTop);
                    if (status != null) Line(g, status, small, s.Old && !s.Refreshing ? p.Warning : p.Muted, statusBox, StringAlignment.Near);
                }
                y += footerHeight;
                return (int)Math.Ceiling(y);
            }
        }

        public static Bitmap Render(PanelState state, bool dark, float scale)
        {
            int height;
            using (var probe = new Bitmap(1, 1))
            using (var g = Graphics.FromImage(probe)) height = Paint(g, state, Palette.Of(dark), false, null);
            var bitmap = new Bitmap((int)(Width * scale), (int)(height * scale));
            using (var g = Graphics.FromImage(bitmap))
            {
                g.ScaleTransform(scale, scale);
                Paint(g, state, Palette.Of(dark), true, null);
            }
            return bitmap;
        }
    }

    sealed class PanelForm : Form
    {
        public PanelState State = new PanelState();
        public Action<string> Act = name => { };
        readonly List<Tuple<RectangleF, string>> hits = new List<Tuple<RectangleF, string>>();
        readonly ToolTip tip = new ToolTip();
        string tipText;
        float scale = 1;
        Screen screen;

        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
        [DllImport("user32.dll")]
        static extern IntPtr MonitorFromPoint(Point point, uint flags);
        [DllImport("shcore.dll")]
        static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);
        const int WM_DPICHANGED = 0x02E0;

        public PanelForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            DoubleBuffered = true;
            KeyPreview = true;
            // On a short screen the panel scrolls rather than cutting off its buttons.
            AutoScroll = true;
            Scroll += (sender, e) => Invalidate();
            MouseWheel += (sender, e) => Invalidate();
            Text = "Observatory";
        }

        protected override CreateParams CreateParams
        {
            // A tool window stays out of Alt+Tab.
            get { var p = base.CreateParams; p.ExStyle |= 0x80; return p; }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // Rounded corners on Windows 11. Older Windows keeps square corners.
            int round = 2;
            try { DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int)); } catch { }
        }

        public void Place(bool reanchor)
        {
            if (reanchor || screen == null) screen = Screen.FromPoint(Cursor.Position);
            using (var g = CreateGraphics())
            {
                scale = ScaleOf(screen, g);
                int height = Painter.Paint(g, State, Palette.Of(Palette.SystemDark()), false, null);
                Rectangle area = screen.WorkingArea, bounds = screen.Bounds;
                int margin = (int)(12 * scale);
                int full = (int)(height * scale);
                int w = (int)(Painter.Width * scale), h = Math.Min(full, area.Height - 2 * margin);
                AutoScrollMinSize = h < full ? new Size(0, full) : Size.Empty;
                // The taskbar is on the edge where the work area is smaller than the screen. Auto-hide leaves none, so use bottom right.
                bool left = area.Left > bounds.Left, top = area.Top > bounds.Top && area.Bottom == bounds.Bottom;
                int x = left ? area.Left + margin : area.Right - w - margin;
                int y = top ? area.Top + margin : area.Bottom - h - margin;
                SetBounds(x, Math.Max(area.Top + margin, y), w, h);
            }
            Invalidate();
        }

        // Each screen has its own scale (Windows 8.1 and later). Older Windows has one for all screens.
        static float ScaleOf(Screen screen, Graphics g)
        {
            try
            {
                uint dpiX, dpiY;
                var middle = new Point(screen.Bounds.Left + screen.Bounds.Width / 2, screen.Bounds.Top + screen.Bounds.Height / 2);
                // 2 is MONITOR_DEFAULTTONEAREST, 0 is MDT_EFFECTIVE_DPI (the scale set in Display settings).
                if (GetDpiForMonitor(MonitorFromPoint(middle, 2), 0, out dpiX, out dpiY) == 0 && dpiX > 0) return dpiX / 96f;
            }
            catch { }
            return g.DpiX / 96f;
        }

        // Sent when the panel lands on a screen with another scale, or the scale changes while it is open.
        // Place sizes the panel for its screen, so Windows' suggested rectangle is not used.
        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == WM_DPICHANGED && screen != null) Place(false);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            var point = new PointF((e.X - AutoScrollPosition.X) / scale, (e.Y - AutoScrollPosition.Y) / scale);
            string text = null;
            foreach (var hit in hits) if (hit.Item2.StartsWith("tip:") && hit.Item1.Contains(point)) text = hit.Item2.Substring(4);
            if (text == tipText) return;
            tipText = text;
            if (text == null) tip.Hide(this); else tip.Show(text, this, e.X + 12, e.Y + 16);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.TranslateTransform(AutoScrollPosition.X, AutoScrollPosition.Y);
            e.Graphics.ScaleTransform(scale, scale);
            Painter.Paint(e.Graphics, State, Palette.Of(Palette.SystemDark()), true, hits);
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            var point = new PointF((e.X - AutoScrollPosition.X) / scale, (e.Y - AutoScrollPosition.Y) / scale);
            foreach (var hit in hits) if (!hit.Item2.StartsWith("tip:") && hit.Item1.Contains(point)) { Act(hit.Item2); return; }
        }

        protected override void OnDeactivate(EventArgs e)
        {
            base.OnDeactivate(e);
            Hide();
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape) Hide();
            else if (e.Control && e.KeyCode == Keys.D) Act("dashboard");
            else if (e.Control && e.KeyCode == Keys.R) Act("refresh");
            else if (e.Control && e.KeyCode == Keys.Q) Act("quit");
        }
    }

    sealed class Glance : ApplicationContext
    {
        readonly NotifyIcon tray = new NotifyIcon();
        readonly ContextMenuStrip menu = new ContextMenuStrip();
        readonly PanelForm panel = new PanelForm();
        readonly System.Windows.Forms.Timer tickTimer = new System.Windows.Forms.Timer();
        readonly System.Windows.Forms.Timer readTimer = new System.Windows.Forms.Timer();
        readonly Settings settings;
        Process tick;
        Process server;
        Process signIn;
        readonly System.Windows.Forms.Timer signInTimer = new System.Windows.Forms.Timer();
        Icon icon;
        SynchronizationContext ui;
        DateTime tickStarted = DateTime.MinValue;
        const int RefreshOnOpenSeconds = 60;
        bool nodeMissing;
        readonly System.Windows.Forms.Timer openTimer = new System.Windows.Forms.Timer();
        int openTries;
        ToolStripItem refreshItem;
        bool openAtPress;

        Glance()
        {
            settings = LoadSettings();
            // The menu strip is a control, so a UI context exists from here on.
            ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
            // Right click keeps a short native menu. Left click opens the panel.
            menu.Items.Add("Open dashboard", null, (sender, e) => OpenDashboard());
            refreshItem = menu.Items.Add("Refresh", null, (sender, e) => RunTick());
            menu.Items.Add("Quit Observatory", null, (sender, e) => Quit());
            menu.Opening += (sender, e) => refreshItem.Enabled = tick == null || tick.HasExited;
            tray.ContextMenuStrip = menu;
            tray.Visible = true;
            // A click on the icon first takes focus from an open panel, which hides it. Remember whether it was open when the press began.
            tray.MouseDown += (sender, e) => { if (e.Button == MouseButtons.Left) openAtPress = panel.Visible; };
            tray.MouseUp += (sender, e) => { if (e.Button == MouseButtons.Left) TogglePanel(); };
            panel.Act = name =>
            {
                if (name == "dashboard") { panel.Hide(); OpenDashboard(); }
                else if (name == "refresh") RunTick();
                else if (name == "signin") StartSignIn();
                else if (name == "quit") Quit();
            };
            // The panel reads sign-in.json every second while a sign-in runs.
            signInTimer.Interval = 1000;
            signInTimer.Tick += (sender, e) => Show();
            tickTimer.Interval = 5 * 60 * 1000;
            tickTimer.Tick += (sender, e) => RunTick();
            tickTimer.Start();
            readTimer.Interval = 30 * 1000;
            readTimer.Tick += (sender, e) => { Show(); RetryIfDue(); };
            readTimer.Start();
            openTimer.Tick += (sender, e) => CheckServer();
            Show();
            RunTick();
        }

        static Settings LoadSettings()
        {
            try
            {
                string file = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "glance.json");
                return new JavaScriptSerializer().Deserialize<Settings>(File.ReadAllText(file, Encoding.UTF8));
            }
            catch { return null; }
        }

        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr window);

        void TogglePanel()
        {
            if (panel.Visible || openAtPress) { panel.Hide(); openAtPress = false; return; }
            Show();
            // Opening the panel on a reading more than a minute old reads every source again.
            var shown = panel.State;
            if (shown == null || !shown.Updated.HasValue || (DateTime.UtcNow - shown.Updated.Value).TotalSeconds > RefreshOnOpenSeconds) RunTick();
            panel.Place(true);
            panel.Show();
            panel.Activate();
            // Windows can refuse focus to a tray app. Without focus the panel would never hide on an outside click.
            if (Form.ActiveForm != panel) SetForegroundWindow(panel.Handle);
        }

        Process Node(string script, bool keep) { return Node(script, keep, ""); }

        Process Node(string script, bool keep, string extra)
        {
            if (settings == null) return null;
            var start = new ProcessStartInfo(settings.node, "\"" + Path.Combine(settings.repo, script) + "\"" + extra);
            start.WorkingDirectory = settings.repo;
            start.EnvironmentVariables["OBSERVATORY_CONFIG"] = settings.config;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.WindowStyle = ProcessWindowStyle.Hidden;
            start.RedirectStandardOutput = !keep;
            start.RedirectStandardError = !keep;
            try
            {
                var process = Process.Start(start);
                if (!keep)
                {
                    process.OutputDataReceived += (s, e) => { };
                    process.ErrorDataReceived += (s, e) => { };
                    process.BeginOutputReadLine();
                    process.BeginErrorReadLine();
                }
                nodeMissing = false;
                return process;
            }
            catch { nodeMissing = true; return null; }
        }

        // One tick for each retryAt: a tick that started after it has already answered it.
        void RetryIfDue()
        {
            var retry = panel.State == null ? null : panel.State.RetryAt;
            if (retry.HasValue && retry.Value <= DateTime.UtcNow && tickStarted < retry.Value) RunTick();
        }

        void RunTick()
        {
            if (tick != null && !tick.HasExited)
            {
                if ((DateTime.UtcNow - tickStarted).TotalSeconds < 270) return;
                StopTree(tick);
            }
            tickStarted = DateTime.UtcNow;
            tick = Node(Path.Combine("scripts", "tick.mjs"), false);
            if (tick == null) { Show(); return; }
            tick.EnableRaisingEvents = true;
            // Exited fires on a pool thread, so hand the update back to the UI thread.
            tick.Exited += (s, e) => ui.Post(_ => Show(), null);
            Show();
        }

        // Runs scripts/claude-sign-in.mjs once at a time. Claude Code opens the browser, and the script reads every source
        // again once Claude is signed in.
        void StartSignIn()
        {
            if (signIn != null && !signIn.HasExited) return;
            signIn = Node(Path.Combine("scripts", "claude-sign-in.mjs"), false);
            if (signIn == null) { Show(); return; }
            signIn.EnableRaisingEvents = true;
            signIn.Exited += (s, e) => ui.Post(_ => { signInTimer.Stop(); Show(); }, null);
            signInTimer.Start();
            Show();
        }

        static void StopTree(Process process)
        {
            try
            {
                if (process == null || process.HasExited) return;
                var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + process.Id + " /T /F");
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                using (var killer = Process.Start(start)) killer.WaitForExit();
                process.WaitForExit();
            }
            catch { }
        }

        static Dictionary<string, object> ReadJson(string file)
        {
            try
            {
                var serializer = new JavaScriptSerializer();
                serializer.MaxJsonLength = 32 * 1024 * 1024;
                return serializer.Deserialize<Dictionary<string, object>>(ReadShared(file));
            }
            catch { return null; }
        }

        void Show()
        {
            PanelState state;
            if (settings == null) state = new PanelState { Notice = "Settings are missing. Run npm run setup again." };
            else
            {
                state = Read(Path.Combine(settings.dataFolder, "public", "local"), DateTime.UtcNow) ?? new PanelState { Notice = "Collecting the first reading\u2026" };
            }
            if (nodeMissing) state.Notice = "Node was not found. Run npm run setup again.";
            state.Refreshing = tick != null && !tick.HasExited;
            if (settings != null) state.ApplySignIn(ReadJson(Path.Combine(settings.dataFolder, "public", "local", "sign-in.json")), signIn != null && !signIn.HasExited);
            panel.State = state;
            if (panel.Visible) panel.Place(false);
            bool current = state.Notice == null && !state.Old && !state.Empty;
            // The tray tip carries the forecast. Windows refuses a tip of 64 characters or more.
            // The same string as beside the Mac icon leads the tip ("60% used, on pace"), then the forecast.
            tray.Text = Tip(state.ShownTip + "\n" + (current ? (state.Headline ?? state.Menu ?? "Observatory") : "Observatory: not updated recently"));
            SetIcon(state.ShownIcon, state.ShownFraction);
        }

        static string Tip(string text)
        {
            return text.Length > 63 ? text.Substring(0, 62) + "\u2026" : text;
        }

        // glance.json from the tick is drawn as it is. Without it (an older collector, or a failed glance step) the
        // panel falls back to the forecast in combined.json.
        static PanelState Read(string folder, DateTime now)
        {
            var glance = ReadJson(Path.Combine(folder, "glance.json"));
            if (glance != null && (PanelState.Get(glance, "schema") as string) == PanelState.GlanceSchema) return PanelState.ParseGlance(glance, now);
            var combined = ReadJson(Path.Combine(folder, "combined.json"));
            return combined == null ? null : PanelState.Parse(combined, now);
        }

        // The tube and its star as glance.json says, at the tray's own size, for the taskbar's theme.
        void SetIcon(string shape, double? fraction)
        {
            bool light = false;
            try
            {
                using (var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                    light = key != null && Convert.ToInt32(key.GetValue("SystemUsesLightTheme", 0)) == 1;
            }
            catch { }
            int side = Math.Max(16, SystemInformation.SmallIconSize.Width);
            using (var bitmap = new Bitmap(side, side))
            using (var graphics = Graphics.FromImage(bitmap))
            {
                graphics.SmoothingMode = SmoothingMode.AntiAlias;
                graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
                Mark.Draw(graphics, side, shape, fraction, light);
                var handle = bitmap.GetHicon();
                var next = (Icon)Icon.FromHandle(handle).Clone();
                DestroyIcon(handle);
                tray.Icon = next;
                if (icon != null) icon.Dispose();
                icon = next;
            }
        }

        [DllImport("user32.dll")]
        static extern bool DestroyIcon(IntPtr handle);

        bool Reachable(string url)
        {
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "HEAD";
                request.Timeout = 1000;
                request.Proxy = null;
                using (var response = (HttpWebResponse)request.GetResponse()) return response.StatusCode == HttpStatusCode.OK;
            }
            catch { return false; }
        }

        void OpenDashboard()
        {
            if (settings == null) return;
            string url = "http://127.0.0.1:" + settings.port + "/";
            if (Reachable(url)) { Browse(url); return; }
            if (server == null || server.HasExited) server = Node("serve-local.mjs", true, " --with-parent");
            openTries = 0;
            openTimer.Stop();
            openTimer.Interval = 500;
            openTimer.Start();
        }

        void Browse(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
        }

        void CheckServer()
        {
            string url = "http://127.0.0.1:" + settings.port + "/";
            openTries++;
            if (Reachable(url) || openTries >= 20) { openTimer.Stop(); Browse(url); }
        }

        static string ReadShared(string file)
        {
            using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(stream, Encoding.UTF8)) return reader.ReadToEnd();
        }

        void Quit()
        {
            tickTimer.Stop();
            readTimer.Stop();
            openTimer.Stop();
            signInTimer.Stop();
            StopTree(signIn);
            StopTree(tick);
            StopTree(server);
            panel.Hide();
            tray.Visible = false;
            ExitThread();
        }

        [DllImport("user32.dll")]
        static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("shcore.dll")]
        static extern int SetProcessDpiAwareness(int value);
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();
        static readonly IntPtr PerMonitorAwareV2 = new IntPtr(-4);

        // Per-monitor awareness keeps the panel sharp on a second screen with a different scale, where
        // system awareness has Windows stretch it. V2 needs Windows 10 1703, V1 (2) Windows 8.1.
        static void UseMonitorDpi()
        {
            try { if (SetProcessDpiAwarenessContext(PerMonitorAwareV2)) return; } catch { }
            try { if (SetProcessDpiAwareness(2) == 0) return; } catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        // `ObservatoryGlance.exe --render glance.json|combined.json out.png light|dark [now] [--sign-in sign-in.json] [--signing-in]`
        // draws the panel to a PNG without a tray, for checking the layout and for documentation screenshots.
        static int Render(string[] args)
        {
            int at = Array.IndexOf(args, "--render");
            if (args.Length < at + 4) return 2;
            var json = ReadJson(args[at + 1]);
            if (json == null) return 2;
            DateTime now = args.Length > at + 4 && PanelState.Date(args[at + 4]).HasValue ? PanelState.Date(args[at + 4]).Value : DateTime.UtcNow;
            var state = (PanelState.Get(json, "schema") as string) == PanelState.GlanceSchema ? PanelState.ParseGlance(json, now) : PanelState.Parse(json, now);
            int status = Array.IndexOf(args, "--sign-in");
            state.ApplySignIn(status >= 0 && status + 1 < args.Length ? ReadJson(args[status + 1]) : null, Array.IndexOf(args, "--signing-in") >= 0);
            Painter.TextScale = TextScale(args);
            using (var image = Painter.Render(state, args[at + 3] == "dark", 2)) image.Save(args[at + 2], System.Drawing.Imaging.ImageFormat.Png);
            return 0;
        }

        // `--text-scale 1.4` draws the panel's text that much larger, for checking that it still fits.
        static float TextScale(string[] args)
        {
            int at = Array.IndexOf(args, "--text-scale");
            double value;
            if (at < 0 || at + 1 >= args.Length || !double.TryParse(args[at + 1], NumberStyles.Float, CultureInfo.InvariantCulture, out value) || value < 0.5 || value > 3) return 1;
            return (float)value;
        }

        // `ObservatoryGlance.exe --layout glance.json out.json [now] [--text-scale n]` lays the panel out without drawing it
        // and writes where each named part landed, as JSON: {"width", "height", "frames": {name: [x, y, width, height]}}.
        // test/panel-layout.test.mjs reads it to check that no two parts of a row overlap and nothing leaves the panel.
        static int Layout(string[] args)
        {
            int at = Array.IndexOf(args, "--layout");
            if (args.Length < at + 3) return 2;
            var json = ReadJson(args[at + 1]);
            if (json == null) return 2;
            DateTime now = args.Length > at + 3 && PanelState.Date(args[at + 3]).HasValue ? PanelState.Date(args[at + 3]).Value : DateTime.UtcNow;
            var state = (PanelState.Get(json, "schema") as string) == PanelState.GlanceSchema ? PanelState.ParseGlance(json, now) : PanelState.Parse(json, now);
            Painter.TextScale = TextScale(args);
            Painter.Frames = new Dictionary<string, RectangleF>();
            int height;
            using (var probe = new Bitmap(1, 1))
            using (var g = Graphics.FromImage(probe)) height = Painter.Paint(g, state, Palette.Of(false), false, null);
            Func<float, string> n = value => value.ToString("0.##", CultureInfo.InvariantCulture);
            var frames = Painter.Frames.OrderBy(pair => pair.Key, StringComparer.Ordinal)
                .Select(pair => "\"" + pair.Key + "\":[" + n(pair.Value.X) + "," + n(pair.Value.Y) + "," + n(pair.Value.Width) + "," + n(pair.Value.Height) + "]");
            File.WriteAllText(args[at + 2], "{\"width\":" + Painter.Width + ",\"height\":" + height + ",\"frames\":{" + string.Join(",", frames) + "}}");
            return 0;
        }

        [STAThread]
        static int Main(string[] args)
        {
            if (Array.IndexOf(args, "--layout") >= 0) return Layout(args);
            if (Array.IndexOf(args, "--render") >= 0) return Render(args);
            UseMonitorDpi();
            bool created;
            using (new Mutex(true, "Local\\ObservatoryGlance", out created))
            {
                if (!created) return 0;
                Application.EnableVisualStyles();
                Application.Run(new Glance());
            }
            return 0;
        }
    }
}
