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

    static double[] Lerp(double[][] stops, double d)
    {
        int i = Math.Max(0, Math.Min(stops.Length - 2, (int)Math.Floor(d)));
        return Mix(stops[i], stops[i + 1], Math.Max(0, Math.Min(1, d - i)));
    }

    static readonly double[][] GoldRows = { new double[] { 214, 194, 170 }, new double[] { 219, 197, 165 }, new double[] { 219, 186, 134 }, new double[] { 203, 151, 90 }, new double[] { 166, 103, 65 } };
    static readonly double[][] FrameRows = { new double[] { 52, 51, 50 }, new double[] { 55, 54, 53 }, new double[] { 46, 45, 44 }, new double[] { 25, 24, 23 }, new double[] { 24, 23, 22 }, new double[] { 40, 39, 38 }, new double[] { 54, 53, 52 }, new double[] { 54, 53, 52 } };
    static readonly double[][] EmptyRows = { new double[] { 74, 72, 72 }, new double[] { 64, 62, 62 }, new double[] { 54, 54, 54 }, new double[] { 43, 43, 42 }, new double[] { 50, 49, 50 } };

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
        else if (band == "end" || band == "dragged-lower") { bandFrom = percent - 10; bandTo = percent; }
        else if (band == "after") { bandFrom = percent + 0.3; bandTo = percent + 8; }
        bandFrom = zero + bar * Math.Max(0, bandFrom) / 100;
        bandTo = zero + bar * Math.Min(100, bandTo) / 100;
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
            double lower = band == "dragged-lower" ? 2 * s : 0;
            double track = Math.Max(0, Math.Min(up + 0.5, 13.5 * s - lower) - Math.Max(up - 0.5, 6.5 * s - lower));
            for (int x = 0; x < w; x++)
            {
                double cx = x + 0.5;
                double[] c = scene == "bright" ? new double[] { 196, 186, 160 } : new double[] { 22 + 10 * Math.Sin(x * 0.01), 20, 18 };
                if (scene == "black") c = new double[] { 0, 0, 0 };
                bool barArea = scene != "loading" && scene != "black" && cx > zero - 20 * s && cx < zero + bar + 20 * s && up < 22 * s;
                if (barArea)
                {
                    c = new double[] { 38, 36, 34 };
                    bool inBar = cx > zero && cx < zero + bar;
                    if (up < 7 * s) c = FrameRows[Math.Min(FrameRows.Length - 1, (int)(up / s))];
                    if (up >= 14 * s) c = new double[] { 55, 54, 53 };
                    if (inBar && up >= 8 * s && up < 13 * s)
                    {
                        double row = (up / s) - 8.5;
                        bool gold = cx > zero + inset && cx < zero + bar - inset && cx < end;
                        c = Lerp(gold ? GoldRows : EmptyRows, row);
                    }
                    for (int i = 1; i < 20; i++)
                    {
                        double centre = zero + i * pitch;
                        if (Math.Abs(cx - centre) <= 2 * s && up >= 7.5 * s && up < 20.5 * s)
                            c = up >= 13 * s ? new double[] { 110, 105, 98 } : new double[] { 72, 68, 62 };
                        if (Math.Abs(cx - centre) <= 1 * s && up >= 2 * s && up < 7 * s)
                            c = (up >= 3 * s && up < 5 * s) ? new double[] { 21, 20, 19 } : new double[] { 23, 22, 21 };
                        if (cx >= centre - 2 * s && cx < centre - 1 * s && up >= 3 * s && up < 5 * s)
                            c = new double[] { 39, 38, 36 };
                    }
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
                bool tagArea = scene != "loading" && scene != "black" && Math.Abs(cx - (zero + bar / 2)) < 123 * s && up >= 16.5 * s && up < 34.75 * s;
                if (tagArea)
                {
                    c = Mix(c, tagBack, 0.72);
                    if (up >= 20 * s && up < 31 * s && Math.Abs(cx - (zero + bar / 2)) < 115 * s && (x * 7 + y * 3) % 11 < 3) c = tagText;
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
