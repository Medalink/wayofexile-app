using System;
using System.Collections.Concurrent;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class FakeGame
{
    const uint WS_POPUP = 0x80000000;
    const uint WS_OVERLAPPEDWINDOW = 0x00CF0000;
    const uint WM_PAINT = 0x000F;
    const uint WM_APP = 0x8000;
    const uint WM_HOTKEY = 0x0312;
    const uint TH32CS_SNAPTHREAD = 0x4;
    const uint THREAD_QUERY_LIMITED_INFORMATION = 0x800;
    const uint GENERIC_ALL = 0x10000000;
    const int GWL_STYLE = -16;
    const uint SWP_NOZORDER = 0x0004;
    const uint SWP_FRAMECHANGED = 0x0020;
    const uint SWP_NOSIZE = 0x0001;
    const uint SWP_NOMOVE = 0x0002;
    const uint SWP_NOACTIVATE = 0x0010;
    const uint SWP_SHOWWINDOW = 0x0040;
    const uint WS_EX_NOACTIVATE = 0x08000000;
    static readonly IntPtr HWND_TOP = IntPtr.Zero;

    delegate IntPtr WndProc(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WNDCLASS
    {
        public uint style; public WndProc proc; public int clsExtra, wndExtra;
        public IntPtr instance, icon, cursor, background;
        public string menu, name;
    }
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr window; public uint message; public IntPtr wParam, lParam; public uint time; public int x, y; }
    [StructLayout(LayoutKind.Sequential)]
    struct PAINTSTRUCT { public IntPtr dc; public int erase; public RECT paint; public int restore, incUpdate; [MarshalAs(UnmanagedType.ByValArray, SizeConst = 32)] public byte[] reserved; }
    [StructLayout(LayoutKind.Sequential)]
    struct BITMAPINFOHEADER { public int size, width, height; public short planes, bitCount; public int compression, sizeImage, xPels, yPels, clrUsed, clrImportant; }
    [StructLayout(LayoutKind.Sequential)]
    struct THREADENTRY32 { public int size, usage, threadId, ownerProcessId, basePriority, deltaPriority, flags; }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr OpenDesktopW(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern ushort RegisterClassW(ref WNDCLASS wc);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowExW(uint ex, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32.dll")] static extern int SetWindowLongW(IntPtr window, int index, int value);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern IntPtr DefWindowProcW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool AdjustWindowRect(ref RECT rect, uint style, bool menu);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, out RECT rect);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] static extern bool UpdateWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool InvalidateRect(IntPtr window, IntPtr rect, bool erase);
    [DllImport("user32.dll")] static extern IntPtr BeginPaint(IntPtr window, out PAINTSTRUCT paint);
    [DllImport("user32.dll")] static extern bool EndPaint(IntPtr window, ref PAINTSTRUCT paint);
    [DllImport("user32.dll")] static extern int GetMessageW(out MSG msg, IntPtr window, uint min, uint max);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessageW(ref MSG msg);
    [DllImport("user32.dll")] static extern bool PostThreadMessageW(uint thread, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool PeekMessageW(out MSG msg, IntPtr window, uint min, uint max, uint remove);
    [DllImport("gdi32.dll")] static extern int SetDIBitsToDevice(IntPtr dc, int x, int y, int w, int h, int sx, int sy, int start, int lines, byte[] bits, ref BITMAPINFOHEADER info, int usage);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, int process);
    [DllImport("kernel32.dll")] static extern bool Thread32First(IntPtr snapshot, ref THREADENTRY32 entry);
    [DllImport("kernel32.dll")] static extern bool Thread32Next(IntPtr snapshot, ref THREADENTRY32 entry);
    [DllImport("kernel32.dll")] static extern IntPtr OpenThread(uint access, bool inherit, int thread);
    [DllImport("kernel32.dll")] static extern int GetThreadDescription(IntPtr thread, out IntPtr description);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static readonly BlockingCollection<string> Commands = new BlockingCollection<string>();
    static readonly WndProc Proc = WindowProc;
    static IntPtr game = IntPtr.Zero, front = IntPtr.Zero;
    static byte[] pixels = new byte[0];
    static int width, height;
    static uint uiThread;

    static IntPtr WindowProc(IntPtr window, uint message, IntPtr wParam, IntPtr lParam)
    {
        if (message == WM_PAINT && window == game)
        {
            PAINTSTRUCT paint;
            IntPtr dc = BeginPaint(window, out paint);
            var info = new BITMAPINFOHEADER { size = 40, width = width, height = -height, planes = 1, bitCount = 32 };
            SetDIBitsToDevice(dc, 0, 0, width, height, 0, 0, 0, height, pixels, ref info, 0);
            EndPaint(window, ref paint);
            return IntPtr.Zero;
        }
        return DefWindowProcW(window, message, wParam, lParam);
    }

    static double[] Mix(double[] under, double[] over, double alpha)
    {
        return new[] { under[0] + (over[0] - under[0]) * alpha, under[1] + (over[1] - under[1]) * alpha, under[2] + (over[2] - under[2]) * alpha };
    }

    static readonly double[][] FrameRows = {
        new double[] { 51, 48, 46 },
        new double[] { 55, 52, 51 },
        new double[] { 61, 58, 55 },
        new double[] { 49, 47, 44 },
        new double[] { 27, 26, 24 },
        new double[] { 25, 24, 22 },
        new double[] { 41, 39, 36 },
        new double[] { 56, 54, 51 },
        new double[] { 61, 59, 56 },
        new double[] { 77, 75, 73 },
        new double[] { 67, 65, 65 },
        new double[] { 57, 56, 55 },
        new double[] { 45, 44, 43 },
        new double[] { 58, 56, 57 },
        new double[] { 100, 97, 97 },
        new double[] { 69, 67, 64 },
        new double[] { 48, 48, 45 },
        new double[] { 49, 46, 45 },
        new double[] { 40, 38, 36 },
        new double[] { 37, 36, 34 },
        new double[] { 61, 59, 57 },
        new double[] { 108, 102, 97 },
        new double[] { 103, 102, 95 }
    };
    static readonly double[][] GoldRows = {
        new double[] { 87, 77, 62 },
        new double[] { 189, 171, 150 },
        new double[] { 198, 178, 149 },
        new double[] { 196, 168, 121 },
        new double[] { 180, 135, 81 },
        new double[] { 135, 92, 70 },
        new double[] { 111, 104, 101 }
    };
    static readonly double[][] MarkRows = {
        new double[] { 47, 47, 47, 47, 47, 47, 47, 47, 47, 47, 47, 47, 47 },
        new double[] { 52, 52, 52, 52, 52, 52, 52, 51, 51, 51, 51, 51, 51 },
        new double[] { 58, 58, 58, 57, 56, 47, 50, 56, 56, 56, 56, 57, 57 },
        new double[] { 47, 47, 47, 49, 40, 27, 25, 40, 47, 47, 47, 46, 46 },
        new double[] { 27, 27, 28, 38, 41, 23, 20, 23, 30, 27, 27, 26, 26 },
        new double[] { 24, 24, 26, 39, 43, 22, 20, 22, 29, 25, 24, 24, 24 },
        new double[] { 38, 39, 40, 47, 53, 25, 22, 29, 41, 38, 38, 38, 38 },
        new double[] { 53, 53, 53, 54, 56, 29, 22, 37, 54, 53, 53, 53, 54 },
        new double[] { 59, 59, 58, 56, 58, 60, 23, 41, 58, 59, 59, 59, 59 },
        new double[] { 76, 75, 73, 60, 70, 63, 43, 37, 65, 74, 75, 75, 75 },
        new double[] { 66, 66, 64, 83, 71, 63, 52, 56, 54, 65, 65, 65, 65 },
        new double[] { 55, 55, 55, 68, 67, 56, 51, 44, 55, 54, 54, 54, 54 },
        new double[] { 44, 44, 45, 54, 67, 59, 47, 41, 46, 45, 45, 45, 44 },
        new double[] { 51, 54, 55, 70, 71, 65, 40, 63, 54, 55, 52, 52, 55 },
        new double[] { 72, 66, 71, 82, 69, 77, 47, 58, 65, 79, 74, 73, 73 },
        new double[] { 70, 89, 66, 89, 96, 69, 55, 59, 72, 75, 79, 82, 67 },
        new double[] { 59, 84, 76, 92, 88, 79, 42, 69, 77, 77, 61, 94, 86 },
        new double[] { 48, 69, 107, 75, 74, 84, 45, 37, 80, 77, 50, 51, 51 },
        new double[] { 39, 42, 58, 116, 97, 106, 71, 79, 70, 45, 40, 39, 39 },
        new double[] { 35, 36, 40, 88, 114, 100, 85, 63, 43, 37, 36, 36, 35 },
        new double[] { 58, 58, 58, 60, 98, 105, 70, 60, 59, 59, 59, 59, 59 },
        new double[] { 103, 103, 103, 100, 92, 105, 83, 98, 102, 103, 103, 103, 102 },
        new double[] { 99, 100, 100, 99, 97, 89, 91, 97, 98, 97, 97, 98, 98 }
    };

    static readonly double[] GoldMarkAlpha = { 0, 0, 0, 0.3, 0.9, 1, 1, 1, 0.4, 0, 0, 0, 0 };
    const int GoldFirstRow = 9, GoldMarkLastRow = 13, MarkReach = 6;
    const double MarkShift = 1.05, BarCentre = 11, MarkerHeight = 7;

    static double[] DesignCell(int row, int offset, bool gold)
    {
        double[] frame = FrameRows[row - 1];
        bool goldRow = gold && row >= GoldFirstRow && row < GoldFirstRow + GoldRows.Length;
        double[] fill = goldRow ? GoldRows[row - GoldFirstRow] : frame;
        if (Math.Abs(offset) > MarkReach) return fill;
        double shade = MarkRows[row - 1][offset + MarkReach] / ((frame[0] + frame[1] + frame[2]) / 3);
        double[] mark = { frame[0] * shade, frame[1] * shade, frame[2] * shade };
        return goldRow && row <= GoldMarkLastRow ? Mix(fill, mark, GoldMarkAlpha[offset + MarkReach]) : mark;
    }

    static double[] BarPixel(double left, double right, double low, double high, bool gold)
    {
        double[] sum = { 0, 0, 0 };
        double total = 0;
        for (int row = Math.Max(1, (int)Math.Floor(low) + 1); row <= Math.Min(FrameRows.Length, (int)Math.Ceiling(high)); row++)
        {
            double rowShare = Math.Min(high, row) - Math.Max(low, row - 1);
            for (int offset = (int)Math.Floor(left + 0.5); offset <= (int)Math.Ceiling(right - 0.5); offset++)
            {
                double share = rowShare * (Math.Min(right, offset + 0.5) - Math.Max(left, offset - 0.5));
                if (share <= 0) continue;
                double[] cell = DesignCell(row, offset, gold);
                for (int k = 0; k < 3; k++) sum[k] += cell[k] * share;
                total += share;
            }
        }
        return total > 0 ? new[] { sum[0] / total, sum[1] / total, sum[2] / total } : FrameRows[FrameRows.Length - 1];
    }

    static void Paint(int w, int h, string percentText, string band, string scene, string tone)
    {
        width = w; height = h;
        pixels = new byte[w * h * 4];
        double s = h / 1440.0;
        double bar = 1910 * s, pitch = bar / 20, zero = w / 2.0 - 1.11 * s - bar / 2;
        bool full = percentText == "full";
        double percent = full ? 100 : double.Parse(percentText, CultureInfo.InvariantCulture);
        double end = zero + bar * percent / 100;
        double inset = 7 * s;
        double bandFrom = -1, bandTo = -1;
        if (band == "before") { bandFrom = percent - 12; bandTo = percent - 4; }
        else if (band == "across") { bandFrom = percent - 5; bandTo = percent + 3; }
        else if (band == "end" || band == "dragged-lower" || band == "raised") { bandFrom = percent - 10; bandTo = percent; }
        else if (band == "after") { bandFrom = percent + 0.3; bandTo = percent + 8; }
        bandFrom = zero + bar * Math.Max(0, bandFrom) / 100;
        bandTo = zero + bar * Math.Min(100, bandTo) / 100;
        double moved = band == "dragged-lower" ? -2 : band == "raised" ? 3 : 0;
        double trackLow = (BarCentre - MarkerHeight / 2 + moved) * s, trackHigh = trackLow + MarkerHeight * s;
        double[] pink = { 255, 51, 102 }, border = { 255, 92, 133 }, dash = { 255, 224, 224 }, tick = { 241, 223, 174 };
        double[] tagBack = { 12, 15, 21 }, tagText = { 255, 215, 215 };
        for (int y = 0; y < h; y++)
        {
            double up = h - (y + 0.5);
            if (up >= 60 * s)
            {
                byte shade = scene == "bright" ? (byte)(tone == "dim" ? 98 : 190) : scene == "black" ? (byte)0 : (byte)(tone == "dim" ? 10 : 20);
                for (int x = 0; x < w; x++)
                {
                    int at = (y * w + x) * 4;
                    pixels[at] = shade; pixels[at + 1] = shade; pixels[at + 2] = shade; pixels[at + 3] = 255;
                }
                continue;
            }
            double track = Math.Max(0, Math.Min(up + 0.5, trackHigh) - Math.Max(up - 0.5, trackLow));
            for (int x = 0; x < w; x++)
            {
                double cx = x + 0.5;
                double[] c = scene == "bright" ? new double[] { 196, 186, 160 } : new double[] { 22 + 10 * Math.Sin(x * 0.01), 20, 18 };
                if (scene == "black") c = new double[] { 0, 0, 0 };
                bool barArea = scene != "loading" && scene != "black" && cx > zero - 20 * s && cx < zero + bar + 20 * s && up < FrameRows.Length * s;
                if (barArea)
                {
                    int nearest = Math.Max(1, Math.Min(19, (int)Math.Round((cx - zero - MarkShift * s) / pitch)));
                    double centre = zero + nearest * pitch + MarkShift * s;
                    bool gold = cx > zero + inset && cx < zero + bar - inset && cx < end;
                    c = BarPixel((x - centre) / s, (x + 1 - centre) / s, (up - 0.5) / s, (up + 0.5) / s, gold);
                    if (bandTo > bandFrom && cx >= bandFrom && cx < bandTo && track > 0)
                    {
                        double alpha = (((int)((cx + y) / 6)) % 2 == 0) ? 0.45 : 0.25;
                        c = Mix(c, pink, alpha * track);
                        if (cx < bandFrom + 2) c = Mix(c, border, track);
                        if (cx >= bandTo - 2 && (y / 2) % 2 == 0) c = Mix(c, dash, 0.78 * track);
                    }
                    for (int i = 1; i < 20; i++)
                        if (Math.Abs(cx - (zero + i * pitch)) < 0.5 && track > 0) c = Mix(c, tick, 0.35 * track);
                }
                bool tagArea = scene != "loading" && scene != "black" && Math.Abs(cx - (zero + bar / 2)) < 123 * s && up >= trackHigh + 3 * s && up < trackHigh + 21.25 * s;
                if (tagArea)
                {
                    c = Mix(c, tagBack, 0.72);
                    if (up >= trackHigh + 6.5 * s && up < trackHigh + 17.5 * s && Math.Abs(cx - (zero + bar / 2)) < 115 * s && (x * 7 + y * 3) % 11 < 3) c = tagText;
                }
                if (scene == "panel" && cx > zero + bar * 0.3 && cx < zero + bar * 0.7 && up < 60 * s) c = new double[] { 30, 25, 20 };
                if (tone == "dim") c = new[] { c[0] * 0.5, c[1] * 0.5, c[2] * 0.5 };
                else if (tone == "hdr") c = new[] { 255 * Math.Pow(c[0] / 255, 0.75), 255 * Math.Pow(c[1] / 255, 0.75), 255 * Math.Pow(c[2] / 255, 0.75) };
                int at = (y * w + x) * 4;
                pixels[at] = (byte)Math.Round(Math.Max(0, Math.Min(255, c[2])));
                pixels[at + 1] = (byte)Math.Round(Math.Max(0, Math.Min(255, c[1])));
                pixels[at + 2] = (byte)Math.Round(Math.Max(0, Math.Min(255, c[0])));
                pixels[at + 3] = 255;
            }
        }
    }

    static string Show(string[] args)
    {
        int w = int.Parse(args[1]), h = int.Parse(args[2]);
        string frame = args.Length > 6 ? args[6] : "borderless";
        Paint(w, h, args[3], args[4], args[5], args.Length > 7 ? args[7] : "sdr");
        uint style = frame == "windowed" ? WS_OVERLAPPEDWINDOW : WS_POPUP;
        var rect = new RECT { right = w, bottom = h };
        if (frame == "windowed") AdjustWindowRect(ref rect, style, false);
        int left = GetSystemMetrics(0) / 2 - w / 2 + rect.left;
        int top = GetSystemMetrics(1) - h + rect.top;
        if (game == IntPtr.Zero)
            game = CreateWindowExW(WS_EX_NOACTIVATE, "POEWindowClass", "Path of Exile 2", style, left, top, rect.right - rect.left, rect.bottom - rect.top, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (game == IntPtr.Zero) return "error no window";
        SetWindowLongW(game, GWL_STYLE, unchecked((int)style));
        SetWindowPos(game, IntPtr.Zero, left, top, rect.right - rect.left, rect.bottom - rect.top, SWP_NOZORDER | SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        if (front != IntPtr.Zero) SetWindowPos(front, HWND_TOP, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
        InvalidateRect(game, IntPtr.Zero, false);
        UpdateWindow(game);
        RECT client;
        GetClientRect(game, out client);
        return "ok " + client.right + " " + client.bottom;
    }

    static string Front(bool on)
    {
        if (on && front == IntPtr.Zero)
        {
            front = CreateWindowExW(WS_EX_NOACTIVATE, "WoexFrontWindow", "Notes", WS_POPUP, 40, 40, 400, 300, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
            SetWindowPos(front, HWND_TOP, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        }
        else if (!on && front != IntPtr.Zero)
        {
            DestroyWindow(front);
            front = IntPtr.Zero;
        }
        return "ok";
    }

    static string Press(int pid, int id)
    {
        IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        var entry = new THREADENTRY32 { size = Marshal.SizeOf(typeof(THREADENTRY32)) };
        int target = 0;
        for (bool more = Thread32First(snapshot, ref entry); more && target == 0; more = Thread32Next(snapshot, ref entry))
        {
            if (entry.ownerProcessId != pid) continue;
            IntPtr thread = OpenThread(THREAD_QUERY_LIMITED_INFORMATION, false, entry.threadId);
            if (thread == IntPtr.Zero) continue;
            IntPtr text;
            if (GetThreadDescription(thread, out text) >= 0 && text != IntPtr.Zero)
            {
                if (Marshal.PtrToStringUni(text) == "wayofexile-hotkeys") target = entry.threadId;
                LocalFree(text);
            }
            CloseHandle(thread);
        }
        CloseHandle(snapshot);
        if (target == 0) return "error no hotkey thread";
        return PostThreadMessageW((uint)target, WM_HOTKEY, new IntPtr(id), IntPtr.Zero) ? "ok" : "error post failed";
    }

    static string Run(string line)
    {
        string[] args = line.Split(' ');
        try
        {
            switch (args[0])
            {
                case "show": return Show(args);
                case "front": return Front(args[1] == "on");
                case "press": return Press(int.Parse(args[1]), int.Parse(args[2]));
                default: return "error unknown " + args[0];
            }
        }
        catch (Exception error)
        {
            return "error " + error.Message.Replace('\n', ' ');
        }
    }

    public static int Main(string[] argv)
    {
        var ready = new ManualResetEvent(false);
        string failure = null;
        var ui = new Thread(() =>
        {
            IntPtr desktop = OpenDesktopW(argv[0], 0, false, GENERIC_ALL);
            if (desktop == IntPtr.Zero || !SetThreadDesktop(desktop))
            {
                failure = "error the e2e desktop " + argv[0] + " could not be opened, so no window was made";
                ready.Set();
                return;
            }
            MSG msg;
            PeekMessageW(out msg, IntPtr.Zero, 0, 0, 0);
            uiThread = GetCurrentThreadId();
            foreach (string name in new[] { "POEWindowClass", "WoexFrontWindow" })
            {
                var wc = new WNDCLASS { proc = Proc, name = name };
                RegisterClassW(ref wc);
            }
            ready.Set();
            while (GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                if (msg.window == IntPtr.Zero && msg.message == WM_APP)
                {
                    string line;
                    while (Commands.TryTake(out line))
                    {
                        Console.Out.WriteLine(Run(line));
                        Console.Out.Flush();
                    }
                    continue;
                }
                TranslateMessage(ref msg);
                DispatchMessageW(ref msg);
            }
        });
        ui.IsBackground = true;
        ui.Start();
        ready.WaitOne();
        if (failure != null)
        {
            Console.Out.WriteLine(failure);
            return 1;
        }
        Console.Out.WriteLine("ready");
        Console.Out.Flush();
        string input;
        while ((input = Console.In.ReadLine()) != null)
        {
            input = input.Trim();
            if (input == "quit") break;
            if (input.Length == 0) continue;
            Commands.Add(input);
            PostThreadMessageW(uiThread, WM_APP, IntPtr.Zero, IntPtr.Zero);
        }
        return 0;
    }
}
