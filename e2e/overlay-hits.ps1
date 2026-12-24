param([int]$Launcher, [int]$AppProcess, [int]$Scale)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class OverlayHits {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string className, string title);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flag);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(long point);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    struct Rect { public int left, top, right, bottom; }

    static IntPtr Hit(int x, int y) => GetAncestor(WindowFromPoint(((long)y << 32) | (uint)x), 2);
    static bool Owned(IntPtr window, int pid) {
        uint process;
        GetWindowThreadProcessId(window, out process);
        return process == pid && IsWindowVisible(window);
    }

    public static string Check(int launcher, int pid, int scale) {
        string result = "hidden desktop unavailable";
        var worker = new Thread(() => {
            var desktop = OpenDesktop("wayofexile-e2e-" + launcher, 0, false, 0x10000000);
            if (desktop == IntPtr.Zero || !SetThreadDesktop(desktop)) return;
            var card = FindWindow(null, "Way of Exile Death");
            var hud = FindWindow(null, "Way of Exile Overlay");
            result = "missing card or overlay";
            if (!Owned(card, pid) || !Owned(hud, pid)) return;
            result = "overlay accepts clicks or card can activate";
            if ((GetWindowLong(hud, -20) & 0x20) == 0 || (GetWindowLong(card, -20) & 0x08000000) == 0) return;
            SetThreadDpiAwarenessContext(new IntPtr(-4));
            Rect r, screen;
            if (!GetWindowRect(card, out r) || !GetWindowRect(hud, out screen)) return;
            result = "card is not at top center";
            if (Math.Abs(r.top-screen.top-(screen.bottom-screen.top)*0.14)>2 || Math.Abs(r.left+r.right-screen.left-screen.right)>2) return;
            int width = 464*scale/100, height = 128*scale/100;
            result = "scaled card size";
            if (!SetWindowPos(card, IntPtr.Zero, (screen.left+screen.right-width)/2, r.top, width, height, 0x14)) return;
            if (!GetWindowRect(card, out r) || r.right-r.left != width || r.bottom-r.top != height) return;
            int x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
            result = "wrong card hit area";
            if (Hit(x,y) != card) return;
            foreach (int xOffset in new[] {80,232,384})
                foreach (int yOffset in new[] {58,100})
                    if (Hit(r.left+xOffset*scale/100,r.top+yOffset*scale/100) != card) return;
            foreach (var hit in new[] {Hit(r.left-1,y), Hit(r.right,y), Hit(x,r.top-1), Hit(x,r.bottom)})
                if (hit == card || hit == hud) return;
            result = "pass";
        });
        worker.Start();
        worker.Join();
        return result;
    }
}
'@
[OverlayHits]::Check($Launcher, $AppProcess, $Scale)
