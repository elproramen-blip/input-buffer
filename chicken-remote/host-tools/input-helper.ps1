# Chicken Remote - Windows input helper
#
# Started automatically by the Node server (server/backends/windows.js).
# Reads one command per line on stdin and injects it with the Win32 SendInput API:
#   K <scan> <extended 0|1> <down 0|1>   keyboard (scan codes, works in games)
#   M <dx> <dy>                         relative mouse move
#   A <x 0-65535> <y 0-65535>           absolute mouse move (primary display)
#   B <button 0-4> <down 0|1>           mouse button
#   W <delta> / H <delta>               vertical / horizontal wheel
#   O <1|0>                             show / hide the "REMOTE CONTROL ACTIVE" bar
#   Q                                   quit
# Writes READY when started and PANIC when the host presses Ctrl+Alt+Shift+X.
#
# Uses only what ships with Windows 10/11 (Windows PowerShell 5.1 + .NET Framework).

$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace ChickenRemote
{
    public static class Native
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT { public uint type; public InputUnion U; }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll")]
        public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        public const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
        public const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_SCANCODE = 0x8;
        public const uint MOUSEEVENTF_MOVE = 0x1, MOUSEEVENTF_LEFTDOWN = 0x2, MOUSEEVENTF_LEFTUP = 0x4,
            MOUSEEVENTF_RIGHTDOWN = 0x8, MOUSEEVENTF_RIGHTUP = 0x10, MOUSEEVENTF_MIDDLEDOWN = 0x20,
            MOUSEEVENTF_MIDDLEUP = 0x40, MOUSEEVENTF_XDOWN = 0x80, MOUSEEVENTF_XUP = 0x100,
            MOUSEEVENTF_WHEEL = 0x800, MOUSEEVENTF_HWHEEL = 0x1000, MOUSEEVENTF_ABSOLUTE = 0x8000;
    }

    public class Overlay : Form
    {
        public Overlay()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(220, 30, 50);
            Opacity = 0.88;
            Width = 470;
            Height = 30;
            Label label = new Label();
            label.Dock = DockStyle.Fill;
            label.ForeColor = Color.White;
            label.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            label.TextAlign = ContentAlignment.MiddleCenter;
            label.Text = "\u25CF  REMOTE CONTROL ACTIVE  -  Ctrl+Alt+Shift+X to disconnect";
            Controls.Add(label);
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                // TOPMOST | TOOLWINDOW | TRANSPARENT (click-through) | LAYERED | NOACTIVATE
                cp.ExStyle |= 0x8 | 0x80 | 0x20 | 0x80000 | 0x8000000;
                return cp;
            }
        }

        public void ShowBar()
        {
            Rectangle screen = Screen.PrimaryScreen.Bounds;
            Location = new Point(screen.Left + (screen.Width - Width) / 2, screen.Top);
            Show();
            TopMost = true;
        }
    }

    public class HotkeyWindow : NativeWindow
    {
        private const int WM_HOTKEY = 0x0312;
        public HotkeyWindow()
        {
            CreateHandle(new CreateParams());
            // MOD_ALT | MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, 'X'
            if (!Native.RegisterHotKey(Handle, 1, 0x1 | 0x2 | 0x4 | 0x4000, 0x58))
                Program.Reply("WARN panic hotkey Ctrl+Alt+Shift+X could not be registered (in use by another app)");
        }
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY) Program.Reply("PANIC");
            base.WndProc(ref m);
        }
    }

    public static class Program
    {
        private static Overlay overlay;
        private static readonly int InputSize = Marshal.SizeOf(typeof(Native.INPUT));
        private static readonly object OutLock = new object();

        public static void Reply(string line)
        {
            lock (OutLock) { Console.Out.WriteLine(line); Console.Out.Flush(); }
        }

        private static void Send(Native.INPUT input)
        {
            Native.INPUT[] arr = new Native.INPUT[] { input };
            if (Native.SendInput(1, arr, InputSize) == 0)
                Console.Error.WriteLine("SendInput blocked (error " + Marshal.GetLastWin32Error() + "). If the game runs as administrator, start Chicken Remote as administrator too.");
        }

        private static void Key(ushort scan, bool extended, bool down)
        {
            Native.INPUT input = new Native.INPUT();
            input.type = Native.INPUT_KEYBOARD;
            input.U.ki.wScan = scan;
            input.U.ki.dwFlags = Native.KEYEVENTF_SCANCODE | (extended ? Native.KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : Native.KEYEVENTF_KEYUP);
            Send(input);
        }

        private static void Mouse(int dx, int dy, uint data, uint flags)
        {
            Native.INPUT input = new Native.INPUT();
            input.type = Native.INPUT_MOUSE;
            input.U.mi.dx = dx;
            input.U.mi.dy = dy;
            input.U.mi.mouseData = data;
            input.U.mi.dwFlags = flags;
            Send(input);
        }

        private static void Button(int b, bool down)
        {
            switch (b)
            {
                case 0: Mouse(0, 0, 0, down ? Native.MOUSEEVENTF_LEFTDOWN : Native.MOUSEEVENTF_LEFTUP); break;
                case 1: Mouse(0, 0, 0, down ? Native.MOUSEEVENTF_MIDDLEDOWN : Native.MOUSEEVENTF_MIDDLEUP); break;
                case 2: Mouse(0, 0, 0, down ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_RIGHTUP); break;
                case 3: Mouse(0, 0, 1, down ? Native.MOUSEEVENTF_XDOWN : Native.MOUSEEVENTF_XUP); break;
                case 4: Mouse(0, 0, 2, down ? Native.MOUSEEVENTF_XDOWN : Native.MOUSEEVENTF_XUP); break;
            }
        }

        private static void SetOverlay(bool show)
        {
            overlay.BeginInvoke((MethodInvoker)delegate
            {
                if (show) overlay.ShowBar(); else overlay.Hide();
            });
        }

        public static bool Handle(string line)
        {
            string[] p = line.Trim().Split(' ');
            if (p.Length == 0 || p[0].Length == 0) return true;
            switch (p[0])
            {
                case "K": Key((ushort)int.Parse(p[1]), p[2] == "1", p[3] == "1"); break;
                case "M": Mouse(int.Parse(p[1]), int.Parse(p[2]), 0, Native.MOUSEEVENTF_MOVE); break;
                case "A": Mouse(int.Parse(p[1]), int.Parse(p[2]), 0, Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE); break;
                case "B": Button(int.Parse(p[1]), p[2] == "1"); break;
                case "W": Mouse(0, 0, unchecked((uint)int.Parse(p[1])), Native.MOUSEEVENTF_WHEEL); break;
                case "H": Mouse(0, 0, unchecked((uint)int.Parse(p[1])), Native.MOUSEEVENTF_HWHEEL); break;
                case "O": SetOverlay(p[1] == "1"); break;
                case "Q": return false;
            }
            return true;
        }

        private static void ReadLoop()
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                try { if (!Handle(line)) break; }
                catch (Exception e) { Console.Error.WriteLine("bad command '" + line + "': " + e.Message); }
            }
            // stdin closed (server stopped) -> exit the UI loop too.
            overlay.BeginInvoke((MethodInvoker)delegate { Application.Exit(); });
        }

        public static void Run()
        {
            Native.SetProcessDPIAware();
            overlay = new Overlay();
            IntPtr forceHandle = overlay.Handle; // create the window handle so BeginInvoke works while hidden
            HotkeyWindow hotkey = new HotkeyWindow();
            Thread reader = new Thread(ReadLoop);
            reader.IsBackground = true;
            reader.Start();
            Reply("READY");
            Application.Run();
            Native.UnregisterHotKey(hotkey.Handle, 1);
            GC.KeepAlive(forceHandle);
        }
    }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies 'System.Windows.Forms', 'System.Drawing'
[ChickenRemote.Program]::Run()
