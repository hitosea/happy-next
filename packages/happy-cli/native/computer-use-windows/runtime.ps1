param(
    [Parameter(Position = 0)]
    [string]$OperationPath,
    # Serve mode emits the Add-Type P/Invoke assembly once per session, avoiding per-operation compilation.
    [switch]$Serve
)

$ErrorActionPreference = "Stop"
# Progress records would corrupt the one-JSON-response-per-line serve pipe.
$ProgressPreference = "SilentlyContinue"
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom
$OutputEncoding = $utf8NoBom

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -ReferencedAssemblies @(
    'System.dll',
    [System.Drawing.Bitmap].Assembly.Location,
    [Windows.Automation.AutomationElement].Assembly.Location,
    [Windows.Automation.AutomationIdentifier].Assembly.Location
) -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class HappyDesktopWin32 {
    // Default proxy discovery needs a typed caller before PowerShell's dynamic stack frames.
    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    public static void InitializeAutomation() {
        System.Windows.Automation.ClientSettings.RegisterClientSideProviders(
            new System.Windows.Automation.ClientSideProviderDescription[0]);
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION data;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)]
        public MOUSEINPUT mouse;
        [FieldOffset(0)]
        public KEYBDINPUT keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint flags;
        public uint time;
        public UIntPtr extraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort virtualKey;
        public ushort scanCode;
        public uint flags;
        public uint time;
        public UIntPtr extraInfo;
    }

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern bool ScreenToClient(IntPtr hwnd, ref POINT point);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hwnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowEnabled(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hwnd, uint command);

    [DllImport("user32.dll", EntryPoint = "GetClassNameW", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder className, int maxCount);

    [DllImport("user32.dll", EntryPoint = "GetWindowTextW", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int maxCount);

    [DllImport("user32.dll", EntryPoint = "GetWindowTextLengthW")]
    private static extern int GetWindowTextLength(IntPtr hwnd);

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    // A visible top-level window of the process; tooltips, menus and their shadows are transient popups, not targets.
    public static bool IsTargetWindow(IntPtr hwnd, int processId) {
        const uint rootAncestor = 2;
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || !IsWindowVisible(hwnd) || GetAncestor(hwnd, rootAncestor) != hwnd) {
            return false;
        }
        uint ownerProcessId;
        GetWindowThreadProcessId(hwnd, out ownerProcessId);
        if (ownerProcessId != (uint)processId) {
            return false;
        }
        var className = new System.Text.StringBuilder(256);
        GetClassName(hwnd, className, className.Capacity);
        var name = className.ToString();
        return name != "tooltips_class32" && name != "#32768" && name != "SysShadow";
    }

    // True when owner is in hwnd's owner chain; a dialog can be owned through another dialog, and the selected window can itself be owned.
    private static bool IsOwnedBy(IntPtr hwnd, IntPtr owner) {
        const uint ownerWindow = 4;
        for (var depth = 0; depth < 16 && hwnd != IntPtr.Zero; depth++) {
            hwnd = GetWindow(hwnd, ownerWindow);
            if (hwnd == owner && owner != IntPtr.Zero) { return true; }
        }
        return false;
    }

    // The process hosting a control that input may go to, or 0. UI Automation lists an owned file dialog in the
    // target's tree even when another process hosts it (Chromium runs the Windows picker in a utility process).
    public static uint ControlProcessId(IntPtr hwnd, int processId, IntPtr target, out IntPtr dialog) {
        dialog = IntPtr.Zero;
        uint owner;
        if (!IsWindow(hwnd) || GetWindowThreadProcessId(hwnd, out owner) == 0) { return 0; }

        const uint rootAncestor = 2;
        var root = GetAncestor(hwnd, rootAncestor);
        var className = new System.Text.StringBuilder(256);
        var ownedDialog = root != IntPtr.Zero && root != target &&
            GetClassName(root, className, className.Capacity) != 0 && className.ToString() == "#32770" &&
            IsOwnedBy(root, target) && IsTargetWindow(root, (int)owner);
        // Why: the target's own controls pass on the process alone, as they did before dialogs were known.
        if (owner == (uint)processId) {
            if (ownedDialog) { dialog = root; }
            return owner;
        }
        if (!ownedDialog || !IsTargetWindow(target, processId)) { return 0; }
        dialog = root;
        return owner;
    }

    // The topmost enabled dialog the target owns, or zero. A modal dialog disables its owner, so keys go to the dialog.
    public static IntPtr FindOwnedDialog(IntPtr target, int processId) {
        var found = IntPtr.Zero;
        EnumWindows((hwnd, _) => {
            IntPtr dialog;
            if (ControlProcessId(hwnd, processId, target, out dialog) == 0 || dialog != hwnd || !IsWindowEnabled(hwnd)) {
                return true;
            }
            found = hwnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    // Process.MainWindowHandle's rule (first visible unowned window in z-order) without transient popups.
    public static IntPtr FindMainTargetWindow(int processId) {
        const uint ownerWindow = 4;
        var found = IntPtr.Zero;
        EnumWindows((hwnd, _) => {
            if (GetWindow(hwnd, ownerWindow) != IntPtr.Zero || !IsTargetWindow(hwnd, processId)) {
                return true;
            }
            found = hwnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    // Reads the caption Windows stores, without sending the target a message, so a hung window cannot block it.
    public static string GetWindowTitle(IntPtr hwnd) {
        var title = new System.Text.StringBuilder(GetWindowTextLength(hwnd) + 1);
        GetWindowText(hwnd, title, title.Capacity);
        return title.ToString();
    }

    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int x, int y);

    [DllImport("user32.dll")]
    public static extern bool GetCursorPos(out POINT point);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);

    // DWMWA_CLOAKED: the shell hides windows on other virtual desktops this way; raising one switches desktops.
    public static bool IsWindowCloaked(IntPtr hwnd) {
        int cloaked;
        return DwmGetWindowAttribute(hwnd, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0;
    }

    [DllImport("user32.dll")]
    public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    public static extern uint SendInput(uint count, INPUT[] inputs, int size);

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern bool BitBlt(IntPtr destHdc, int destX, int destY, int width, int height, IntPtr srcHdc, int srcX, int srcY, uint rop);

    [DllImport("user32.dll")]
    private static extern bool GetClientRect(IntPtr hwnd, out RECT rect);

    [DllImport("user32.dll")]
    private static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);

    [DllImport("user32.dll")]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", SetLastError = true)]
    private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);

    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeoutString(IntPtr hwnd, uint message, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr result);

    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeoutBuffer(IntPtr hwnd, uint message, IntPtr wParam, System.Text.StringBuilder lParam, uint flags, uint timeout, out IntPtr result);

    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hwnd);

    [DllImport("user32.dll", EntryPoint = "PostMessageW")]
    public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern IntPtr GetParent(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern int GetDlgCtrlID(IntPtr hwnd);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    public static extern int GetWindowLong(IntPtr hwnd, int index);

    [DllImport("user32.dll")]
    private static extern bool IsHungAppWindow(IntPtr hwnd);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern uint SetThreadExecutionState(uint esFlags);

    private static long _lastWakeTicks = 0;

    // ES_SYSTEM_REQUIRED (0x1) | ES_DISPLAY_REQUIRED (0x2)
    public static void WakeDisplayIfNeeded(long minIntervalMs = 10000) {
        long now = DateTime.UtcNow.Ticks;
        if (now - _lastWakeTicks < minIntervalMs * TimeSpan.TicksPerMillisecond) {
            return;
        }
        _lastWakeTicks = now;
        try {
            SetThreadExecutionState(0x00000001u | 0x00000002u);
        } catch {
            // Best-effort only.
        }
    }

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass, IntPtr information, int length, out int returnLength);

    [DllImport("advapi32.dll")]
    private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);

    [DllImport("advapi32.dll")]
    private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);

    // WM_NULL round trip; SMTO_ABORTIFHUNG returns at once for a window Windows already marks hung.
    public static bool IsWindowHung(IntPtr hwnd, uint timeoutMilliseconds) {
        IntPtr result;
        if (SendMessageTimeout(hwnd, 0, IntPtr.Zero, IntPtr.Zero, 0x0002, timeoutMilliseconds, out result) != IntPtr.Zero) {
            return false;
        }
        const int errorTimeout = 1460;
        // Other failures (a closed window, UIPI refusing an elevated target) are not hangs.
        return Marshal.GetLastWin32Error() == errorTimeout || IsHungAppWindow(hwnd);
    }

    const uint AbortIfHung = 0x0002;
    const uint EditMessageTimeoutMilliseconds = 2000;

    // EM_REPLACESEL: user32 marshals its string across processes and the edit needs no focus; false when it did not answer.
    public static bool ReplaceEditSelection(IntPtr hwnd, string text) {
        IntPtr result;
        return SendMessageTimeoutString(hwnd, 0x00C2, new IntPtr(1), text, AbortIfHung, EditMessageTimeoutMilliseconds, out result) != IntPtr.Zero;
    }

    // WM_GETTEXT, at most maxLength characters; null when the window did not answer.
    public static string GetEditText(IntPtr hwnd, int maxLength) {
        IntPtr length;
        if (SendMessageTimeout(hwnd, 0x000E, IntPtr.Zero, IntPtr.Zero, AbortIfHung, EditMessageTimeoutMilliseconds, out length) == IntPtr.Zero) { return null; }
        if (length.ToInt64() <= 0) { return ""; }
        var capacity = (int)Math.Min(Math.Max(0L, length.ToInt64()), (long)maxLength) + 1;
        var buffer = new System.Text.StringBuilder(capacity);
        IntPtr copied;
        if (SendMessageTimeoutBuffer(hwnd, 0x000D, new IntPtr(capacity), buffer, AbortIfHung, EditMessageTimeoutMilliseconds, out copied) == IntPtr.Zero) { return null; }
        return buffer.ToString();
    }

    // A control message with no pointer arguments; null when the window did not answer.
    public static long? SendControlMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam) {
        IntPtr result;
        if (SendMessageTimeout(hwnd, message, wParam, lParam, AbortIfHung, EditMessageTimeoutMilliseconds, out result) == IntPtr.Zero) { return null; }
        return result.ToInt64();
    }

    // An exact-name search such as CB_FINDSTRINGEXACT, whose string user32 marshals across processes; null when unanswered.
    public static long? FindControlString(IntPtr hwnd, uint message, int start, string name) {
        IntPtr result;
        if (SendMessageTimeoutString(hwnd, message, new IntPtr(start), name, AbortIfHung, EditMessageTimeoutMilliseconds, out result) == IntPtr.Zero) { return null; }
        return result.ToInt64();
    }

    // An item's text through a length/text message pair such as CB_GETLBTEXTLEN/CB_GETLBTEXT; null when unanswered.
    public static string GetControlItemText(IntPtr hwnd, uint lengthMessage, uint textMessage, int index) {
        IntPtr length;
        if (SendMessageTimeout(hwnd, lengthMessage, new IntPtr(index), IntPtr.Zero, AbortIfHung, EditMessageTimeoutMilliseconds, out length) == IntPtr.Zero || length.ToInt64() < 0) { return null; }
        var buffer = new System.Text.StringBuilder((int)length.ToInt64() + 1);
        IntPtr copied;
        if (SendMessageTimeoutBuffer(hwnd, textMessage, new IntPtr(index), buffer, AbortIfHung, EditMessageTimeoutMilliseconds, out copied) == IntPtr.Zero) { return null; }
        return buffer.ToString();
    }

    public static int GetClientHeight(IntPtr hwnd) {
        RECT rect;
        return GetClientRect(hwnd, out rect) ? rect.Bottom - rect.Top : 0;
    }

    // EM_GETSEL as [start, end]; null when the edit did not answer or an offset is past the 16-bit return value.
    public static int[] GetEditSelection(IntPtr hwnd) {
        IntPtr result;
        if (SendMessageTimeout(hwnd, 0x00B0, IntPtr.Zero, IntPtr.Zero, AbortIfHung, EditMessageTimeoutMilliseconds, out result) == IntPtr.Zero) { return null; }
        var packed = result.ToInt64() & 0xFFFFFFFFL;
        if (packed == 0xFFFFFFFFL) { return null; }
        return new[] { (int)(packed & 0xFFFF), (int)(packed >> 16) };
    }

    [DllImport("user32.dll")]
    public static extern uint MapVirtualKeyW(uint code, uint mapType);

    public static bool SendKeyCode(ushort vk, bool keyUp, bool extended) {
        const uint keyboardInput = 1;
        const uint extendedFlag = 0x0001;
        const uint keyUpFlag = 0x0002;
        uint flags = 0;
        if (extended) { flags |= extendedFlag; }
        if (keyUp) { flags |= keyUpFlag; }
        var scan = (ushort)(MapVirtualKeyW(vk, 0) & 0xFF);
        var input = new INPUT {
            type = keyboardInput,
            data = new INPUTUNION {
                keyboard = new KEYBDINPUT {
                    virtualKey = vk,
                    scanCode = scan,
                    flags = flags,
                    time = 0,
                    extraInfo = UIntPtr.Zero
                }
            }
        };
        var values = new[] { input };
        return SendInput(1, values, Marshal.SizeOf(typeof(INPUT))) == 1;
    }

    // One SendInput batch of KEYEVENTF_UNICODE characters, so any layout types them and no other input interleaves.
    public static bool SendUnicodeText(string text) {
        const uint keyboardInput = 1;
        const uint keyUp = 0x0002;
        const uint unicode = 0x0004;
        const byte returnKey = 0x0D;
        const byte tabKey = 0x09;
        var inputs = new List<INPUT>();
        foreach (var unit in text) {
            if (unit == '\r') { continue; }
            // Why: Return and Tab go as keys, as SendKeys sent them, so dialogs and forms act on them.
            if (unit == '\n' || unit == '\t') {
                var key = unit == '\n' ? returnKey : tabKey;
                inputs.Add(KeyboardInput(keyboardInput, key, 0));
                inputs.Add(KeyboardInput(keyboardInput, key, keyUp));
                continue;
            }
            inputs.Add(UnicodeInput(unit, unicode));
            inputs.Add(UnicodeInput(unit, unicode | keyUp));
        }
        var values = inputs.ToArray();
        if (values.Length == 0) { return true; }
        return SendInput((uint)values.Length, values, Marshal.SizeOf(typeof(INPUT))) == (uint)values.Length;
    }

    // Mandatory integrity RID (0x2000 medium, 0x3000 high), or -1 when the process cannot be queried.
    public static int GetProcessIntegrityLevel(int processId) {
        const uint processQueryLimitedInformation = 0x1000;
        const uint tokenQuery = 0x0008;
        const int tokenIntegrityLevel = 25;
        var process = OpenProcess(processQueryLimitedInformation, false, processId);
        if (process == IntPtr.Zero) { return -1; }
        var token = IntPtr.Zero;
        var buffer = IntPtr.Zero;
        try {
            if (!OpenProcessToken(process, tokenQuery, out token)) { return -1; }
            int length;
            GetTokenInformation(token, tokenIntegrityLevel, IntPtr.Zero, 0, out length);
            if (length <= 0) { return -1; }
            buffer = Marshal.AllocHGlobal(length);
            if (!GetTokenInformation(token, tokenIntegrityLevel, buffer, length, out length)) { return -1; }
            var sid = Marshal.ReadIntPtr(buffer);
            int count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
            if (count <= 0) { return -1; }
            return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
        } finally {
            if (buffer != IntPtr.Zero) { Marshal.FreeHGlobal(buffer); }
            if (token != IntPtr.Zero) { CloseHandle(token); }
            CloseHandle(process);
        }
    }

    private sealed class WindowCapture {
        private readonly object gate = new object();
        private readonly IntPtr hwnd;
        private readonly int width;
        private readonly int height;
        private bool abandoned;
        private System.Drawing.Bitmap result;

        public WindowCapture(IntPtr hwnd, int width, int height) {
            this.hwnd = hwnd;
            this.width = width;
            this.height = height;
        }

        public void Run() {
            System.Drawing.Bitmap bitmap = null;
            try { bitmap = RenderWindow(hwnd, width, height); } catch {}
            lock (gate) {
                if (abandoned) {
                    if (bitmap != null) { bitmap.Dispose(); }
                } else {
                    result = bitmap;
                }
            }
        }

        public System.Drawing.Bitmap Take() {
            lock (gate) {
                abandoned = true;
                return result;
            }
        }
    }

    // Renders the window itself, so covering windows are not captured; null when the render is unusable or too slow.
    public static System.Drawing.Bitmap CaptureWindow(IntPtr hwnd, int width, int height, int timeoutMilliseconds) {
        var capture = new WindowCapture(hwnd, width, height);
        var thread = new System.Threading.Thread(capture.Run);
        thread.IsBackground = true;
        thread.Start();
        // Why: PrintWindow waits on the target's WM_PRINT with no timeout; a stuck render must not stall the serve loop.
        thread.Join(timeoutMilliseconds);
        return capture.Take();
    }

    // Fallback screen-region capture via GDI BitBlt when PrintWindow renders blank; avoids the managed desktop-capture call that trips Defender AMSI in PowerShell.
    public static System.Drawing.Bitmap CaptureScreenRegion(int x, int y, int width, int height) {
        const uint srcCopy = 0x00CC0020;
        if (width <= 0 || height <= 0) { return null; }
        var screenDc = GetDC(IntPtr.Zero);
        if (screenDc == IntPtr.Zero) { return null; }
        System.Drawing.Bitmap bitmap = null;
        try {
            bitmap = new System.Drawing.Bitmap(width, height, System.Drawing.Imaging.PixelFormat.Format32bppRgb);
            using (var graphics = System.Drawing.Graphics.FromImage(bitmap)) {
                var destDc = graphics.GetHdc();
                try {
                    if (!BitBlt(destDc, 0, 0, width, height, screenDc, x, y, srcCopy)) {
                        return null;
                    }
                } finally {
                    graphics.ReleaseHdc(destDc);
                }
            }
            var result = bitmap;
            bitmap = null;
            return result;
        } finally {
            if (bitmap != null) { bitmap.Dispose(); }
            ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    private static System.Drawing.Bitmap RenderWindow(IntPtr hwnd, int width, int height) {
        var previousDpiContext = IntPtr.Zero;
        try {
            // Per-monitor-aware V2: a DPI-unaware caller would get a scaled rect but a full-size render.
            previousDpiContext = SetThreadDpiAwarenessContext(new IntPtr(-4));
        } catch (EntryPointNotFoundException) {}
        System.Drawing.Bitmap rendered = null;
        try {
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) { return null; }
            var renderedWidth = rect.Right - rect.Left;
            var renderedHeight = rect.Bottom - rect.Top;
            if (renderedWidth <= 0 || renderedHeight <= 0) { return null; }
            rendered = new System.Drawing.Bitmap(renderedWidth, renderedHeight, System.Drawing.Imaging.PixelFormat.Format32bppRgb);
            var printed = false;
            using (var graphics = System.Drawing.Graphics.FromImage(rendered)) {
                var hdc = graphics.GetHdc();
                try {
                    // PW_RENDERFULLCONTENT includes DirectComposition content (Chromium, Electron, WinUI).
                    printed = PrintWindow(hwnd, hdc, 2);
                } finally {
                    graphics.ReleaseHdc(hdc);
                }
            }
            if (!printed) { return null; }
            var whole = new System.Drawing.Rectangle(0, 0, renderedWidth, renderedHeight);
            if (UniformColor(rendered, whole) >= 0) { return null; }
            // A black client area inside a drawn frame means the content itself did not render.
            var client = GetClientRegion(hwnd, rect, renderedWidth, renderedHeight);
            if (client.Width > 0 && client.Height > 0 && UniformColor(rendered, client) == 0) { return null; }
            if (renderedWidth == width && renderedHeight == height) {
                var result = rendered;
                rendered = null;
                return result;
            }
            // Keep screenshot pixels in the same window coordinate space as element frames and clicks.
            var scaled = new System.Drawing.Bitmap(width, height, System.Drawing.Imaging.PixelFormat.Format32bppRgb);
            using (var graphics = System.Drawing.Graphics.FromImage(scaled)) {
                graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
                graphics.DrawImage(rendered, 0, 0, width, height);
            }
            return scaled;
        } finally {
            if (rendered != null) { rendered.Dispose(); }
            if (previousDpiContext != IntPtr.Zero) { SetThreadDpiAwarenessContext(previousDpiContext); }
        }
    }

    // Uniform 24-bit color of the region, or -1 when it holds more than one color.
    private static int UniformColor(System.Drawing.Bitmap bitmap, System.Drawing.Rectangle region) {
        var data = bitmap.LockBits(region, System.Drawing.Imaging.ImageLockMode.ReadOnly, System.Drawing.Imaging.PixelFormat.Format32bppRgb);
        try {
            var row = new int[region.Width];
            var first = Marshal.ReadInt32(data.Scan0) & 0xFFFFFF;
            for (var y = 0; y < region.Height; y++) {
                Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), row, 0, row.Length);
                foreach (var pixel in row) {
                    if ((pixel & 0xFFFFFF) != first) { return -1; }
                }
            }
            return first;
        } finally {
            bitmap.UnlockBits(data);
        }
    }

    // Client area in window-bitmap coordinates, clipped to the bitmap; empty when unknown.
    private static System.Drawing.Rectangle GetClientRegion(IntPtr hwnd, RECT window, int width, int height) {
        RECT client;
        var origin = new POINT();
        if (!GetClientRect(hwnd, out client) || !ClientToScreen(hwnd, ref origin)) { return System.Drawing.Rectangle.Empty; }
        var region = new System.Drawing.Rectangle(origin.X - window.Left, origin.Y - window.Top, client.Right - client.Left, client.Bottom - client.Top);
        region.Intersect(new System.Drawing.Rectangle(0, 0, width, height));
        return region;
    }

    public static void SendModifiedClick(byte[] modifiers, uint mouseDown, uint mouseUp) {
        const uint keyboardInput = 1;
        const uint mouseInput = 0;
        const uint keyUp = 0x0002;
        var inputs = new List<INPUT>();
        foreach (var modifier in modifiers) {
            inputs.Add(KeyboardInput(keyboardInput, modifier, 0));
        }
        inputs.Add(MouseInput(mouseInput, mouseDown));
        inputs.Add(MouseInput(mouseInput, mouseUp));
        for (var index = modifiers.Length - 1; index >= 0; index--) {
            inputs.Add(KeyboardInput(keyboardInput, modifiers[index], keyUp));
        }
        var values = inputs.ToArray();
        var sent = SendInput((uint)values.Length, values, Marshal.SizeOf(typeof(INPUT)));
        if (sent != (uint)values.Length) {
            var releases = new List<INPUT>();
            releases.Add(MouseInput(mouseInput, mouseUp));
            for (var index = modifiers.Length - 1; index >= 0; index--) {
                releases.Add(KeyboardInput(keyboardInput, modifiers[index], keyUp));
            }
            var releaseValues = releases.ToArray();
            SendInput((uint)releaseValues.Length, releaseValues, Marshal.SizeOf(typeof(INPUT)));
            throw new InvalidOperationException("SendInput did not complete the modified click");
        }
    }

    private static INPUT KeyboardInput(uint type, byte virtualKey, uint flags) {
        return new INPUT {
            type = type,
            data = new INPUTUNION {
                keyboard = new KEYBDINPUT { virtualKey = virtualKey, flags = flags }
            }
        };
    }

    private static INPUT UnicodeInput(char unit, uint flags) {
        return new INPUT {
            type = 1,
            data = new INPUTUNION {
                keyboard = new KEYBDINPUT { scanCode = unit, flags = flags }
            }
        };
    }

    private static INPUT MouseInput(uint type, uint flags) {
        return new INPUT {
            type = type,
            data = new INPUTUNION {
                mouse = new MOUSEINPUT { flags = flags }
            }
        };
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFOEX {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcess(string applicationName, System.Text.StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory, ref STARTUPINFOEX startupInfo, out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr attributeList, int attributeCount, int flags, ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr attributeList, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previousValue, IntPtr returnSize);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr attributeList);

    [DllImport("user32.dll")]
    private static extern IntPtr GetShellWindow();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int width, int height, uint flags);

    // Starts an app without handing it the caller's right to take the foreground (design from agent-desktop #615):
    // the desktop shell is its parent, and its first ShowWindow is SW_SHOWNOACTIVATE.
    public static int LaunchWithoutForeground(string executable, string workingDirectory) {
        const uint processCreateProcess = 0x0080;
        const uint extendedStartupInfoPresent = 0x00080000;
        const int procThreadAttributeParentProcess = 0x00020000;
        const int startfUseShowWindow = 0x0001;
        const short swShowNoActivate = 4;
        uint shellProcessId;
        GetWindowThreadProcessId(GetShellWindow(), out shellProcessId);
        if (shellProcessId == 0) {
            throw new InvalidOperationException("no desktop shell is running to start the app under");
        }
        var shell = OpenProcess(processCreateProcess, false, (int)shellProcessId);
        if (shell == IntPtr.Zero) {
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "could not open the desktop shell process");
        }
        var attributes = IntPtr.Zero;
        var parentHandle = IntPtr.Zero;
        var attributesInitialized = false;
        try {
            var size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            attributes = Marshal.AllocHGlobal(size);
            if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            attributesInitialized = true;
            // CreateProcess reads the handle through this pointer, so it must outlive the call.
            parentHandle = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(parentHandle, shell);
            if (!UpdateProcThreadAttribute(attributes, 0, (IntPtr)procThreadAttributeParentProcess, parentHandle, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            var startup = new STARTUPINFOEX();
            startup.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            startup.StartupInfo.dwFlags = startfUseShowWindow;
            startup.StartupInfo.wShowWindow = swShowNoActivate;
            startup.lpAttributeList = attributes;
            PROCESS_INFORMATION process;
            var commandLine = new System.Text.StringBuilder("\"" + executable + "\"");
            if (!CreateProcess(executable, commandLine, IntPtr.Zero, IntPtr.Zero, false, extendedStartupInfoPresent, IntPtr.Zero, workingDirectory, ref startup, out process)) {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
            return process.dwProcessId;
        } finally {
            if (attributesInitialized) { DeleteProcThreadAttributeList(attributes); }
            if (attributes != IntPtr.Zero) { Marshal.FreeHGlobal(attributes); }
            if (parentHandle != IntPtr.Zero) { Marshal.FreeHGlobal(parentHandle); }
            CloseHandle(shell);
        }
    }

    // Bottom of the z-order without activating: the window stays restored and drivable but covers nothing.
    public static bool SendWindowToBack(IntPtr hwnd) {
        const uint swpNoSize = 0x0001;
        const uint swpNoMove = 0x0002;
        const uint swpNoActivate = 0x0010;
        return SetWindowPos(hwnd, new IntPtr(1), 0, 0, 0, 0, swpNoSize | swpNoMove | swpNoActivate);
    }
}
"@

[HappyDesktopWin32]::InitializeAutomation()

$MaxNodes = 1200
$MaxDepth = 64
$TextLimit = 500
$EditReadbackLimit = 1048576
$MaxScreenshotPngBytes = 900000
$MaxScreenshotEdge = 1280
$MinScreenshotScale = 0.25
$JpegScreenshotQuality = 80
$ScreenshotScaleStep = 0.85
# Windows' own hung-window threshold, so a briefly busy app is not reported as hung; still far under the request timeout.
$WindowResponseTimeoutMilliseconds = 5000
$BlockedAppFragments = @(
    "1password",
    "bitwarden",
    "dashlane",
    "lastpass",
    "nordpass",
    "proton pass"
)

$MouseEvents = @{
    LeftDown = 0x0002
    LeftUp = 0x0004
    RightDown = 0x0008
    RightUp = 0x0010
    MiddleDown = 0x0020
    MiddleUp = 0x0040
    Wheel = 0x0800
    HorizontalWheel = 0x01000
}

function Write-HappyJson($Payload) {
    $Payload | ConvertTo-Json -Depth 100 -Compress
}

function New-HappyFrame([double]$X, [double]$Y, [double]$Width, [double]$Height) {
    if ($Width -le 0 -or $Height -le 0) { return $null }
    [pscustomobject]@{ x = $X; y = $Y; width = $Width; height = $Height }
}

function Read-HappyOperation([string]$Path) {
    Get-Content -Raw -Encoding UTF8 -Path $Path | ConvertFrom-Json
}

function ConvertTo-HappyLParam([int]$X, [int]$Y) {
    [IntPtr]((($Y -band 0xffff) -shl 16) -bor ($X -band 0xffff))
}

function ConvertTo-HappyWheelParam([int]$Delta) {
    [IntPtr](($Delta -band 0xffff) -shl 16)
}

function Get-HappyWindowProcesses {
    @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Sort-Object ProcessName, Id)
}

function Find-HappyProcess([string]$Query) {
    $needle = ""
    if ($null -ne $Query) { $needle = $Query.Trim() }
    if ([string]::IsNullOrWhiteSpace($needle)) { throw 'appNotFound("")' }
    $byPid = $needle.StartsWith("pid:", [System.StringComparison]::OrdinalIgnoreCase)
    if ($byPid) {
        $needle = $needle.Substring(4)
    }

    $parsedProcessId = 0
    $processes = Get-HappyWindowProcesses
    if ([int]::TryParse($needle, [ref]$parsedProcessId)) {
        $match = $processes | Where-Object { $_.Id -eq $parsedProcessId } | Select-Object -First 1
        if ($null -ne $match) {
            Assert-HappyProcessAllowed $match
            return $match
        }
    }
    # Why: a pid: query names one process; matching its digits against window titles would pick another app.
    if ($byPid) { throw "appNotFound(`"$Query`")" }

    $processNeedle = $needle
    if ($processNeedle.EndsWith(".exe", [System.StringComparison]::OrdinalIgnoreCase)) {
        $processNeedle = $processNeedle.Substring(0, $processNeedle.Length - 4)
    }

    $match = $processes | Where-Object {
        $_.ProcessName -ieq $processNeedle -or
        "$($_.ProcessName).exe" -ieq $needle -or
        $_.MainWindowTitle -ieq $needle -or
        $_.MainWindowTitle -ilike "*$needle*"
    } | Select-Object -First 1
    if ($null -ne $match) {
        Assert-HappyProcessAllowed $match
        return $match
    }

    throw "appNotFound(`"$Query`")"
}

function Assert-HappyProcessAllowed($Process, [string]$WindowTitle = "") {
    $values = @($Process.ProcessName, $Process.MainWindowTitle, $WindowTitle) | ForEach-Object { ([string]$_).ToLowerInvariant() }
    foreach ($fragment in $BlockedAppFragments) {
        foreach ($value in $values) {
            if ($value.Contains($fragment)) {
                throw "appBlocked(`"$($Process.ProcessName)`")"
            }
        }
    }
}

function Test-HappyBrowserProcess($Process) {
    $name = ([string]$Process.ProcessName).ToLowerInvariant()
    $browserProcesses = @(
        "arc",
        "brave",
        "chrome",
        "chromium",
        "firefox",
        "librewolf",
        "msedge",
        "opera",
        "vivaldi",
        "zen"
    )
    $browserProcesses -contains $name
}

# Why: MainWindowHandle is a z-order guess that moves to a tooltip or another window, so the id the agent holds is the window.
function Resolve-HappyTargetWindow($Process, $WindowId, $WindowIndex) {
    if ($null -ne $WindowIndex -and [int]$WindowIndex -ne 0) {
        throw "windowNotFound(`"$WindowIndex`")"
    }
    if ($null -ne $WindowId) {
        $handle = [IntPtr][int64]$WindowId
        if (-not [HappyDesktopWin32]::IsTargetWindow($handle, [int]$Process.Id)) {
            throw "windowNotFound(`"$WindowId`")"
        }
    } else {
        $handle = [HappyDesktopWin32]::FindMainTargetWindow([int]$Process.Id)
        if ($handle -eq [IntPtr]::Zero) {
            throw "No top-level UI Automation window is available for $($Process.ProcessName)."
        }
    }
    Assert-HappyProcessAllowed $Process ([HappyDesktopWin32]::GetWindowTitle($handle))
    $handle
}

function Get-HappyRootElement($Process, [IntPtr]$WindowHandle) {
    if ([HappyDesktopWin32]::IsWindowHung($WindowHandle, $WindowResponseTimeoutMilliseconds)) {
        throw "window_not_responding: $(Get-HappyAppName $Process) is not responding; nothing was read from or sent to it"
    }
    [Windows.Automation.AutomationElement]::FromHandle($WindowHandle)
}

function Assert-HappyInputAllowed($Process) {
    $targetLevel = [HappyDesktopWin32]::GetProcessIntegrityLevel([int]$Process.Id)
    $ownLevel = [HappyDesktopWin32]::GetProcessIntegrityLevel($PID)
    # Why: UIPI silently drops input to a higher-integrity process; unknown levels proceed as before.
    if ($targetLevel -lt 0 -or $ownLevel -lt 0 -or $targetLevel -le $ownLevel) { return }
    throw "target_elevated: $(Get-HappyAppName $Process) runs as administrator, so Windows blocks input to it from Happy; no input was sent"
}

function Get-HappyWindowFrame([IntPtr]$WindowHandle, $RootElement) {
    $rect = New-Object HappyDesktopWin32+RECT
    if ([HappyDesktopWin32]::GetWindowRect($WindowHandle, [ref]$rect)) {
        return New-HappyFrame $rect.Left $rect.Top ($rect.Right - $rect.Left) ($rect.Bottom - $rect.Top)
    }

    try {
        $bounds = $RootElement.Current.BoundingRectangle
        if (-not $bounds.IsEmpty) {
            return New-HappyFrame $bounds.X $bounds.Y $bounds.Width $bounds.Height
        }
    } catch {}
    $null
}

function Get-HappyAppName($Process) {
    if ($Process.ProcessName -eq "ApplicationFrameHost" -and -not [string]::IsNullOrWhiteSpace($Process.MainWindowTitle)) {
        return [string]$Process.MainWindowTitle
    }
    [string]$Process.ProcessName
}

function New-HappyAppRecord($Process) {
    [pscustomobject]@{
        name = Get-HappyAppName $Process
        bundleIdentifier = $Process.ProcessName
        bundleId = $Process.ProcessName
        pid = [int]$Process.Id
    }
}

function Invoke-HappyWindowPatternActivation($RootElement) {
    # Why: reapplying the current visual state lets the window's provider activate it when Windows refuses our raise (agent-desktop #651).
    # Only for maximized windows: re-applying Normal restores a snapped window's pre-snap size.
    try {
        $pattern = $RootElement.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
        $maximized = [Windows.Automation.WindowVisualState]::Maximized
        if ($pattern.Current.WindowVisualState -eq $maximized) { $pattern.SetWindowVisualState($maximized) }
    } catch {}
}

# Brings only the target window to the front; returns $null once it is the foreground window, otherwise why not.
function Restore-HappyWindow([IntPtr]$Handle, $RootElement) {
    if ([HappyDesktopWin32]::IsWindowCloaked($Handle)) {
        return "it is on another virtual desktop, and raising it would switch the user's desktop"
    }
    # Why: SW_RESTORE also un-maximizes, which moves the frame the agent targeted.
    if ([HappyDesktopWin32]::IsIconic($Handle)) {
        [void][HappyDesktopWin32]::ShowWindow($Handle, 9)
    }
    if (Test-HappyWindowFocused $Handle) { return $null }
    # Why: Windows often refuses a background process's raise; after one refusal try the UIA route, then one more raise.
    [void][HappyDesktopWin32]::SetForegroundWindow($Handle)
    if (Wait-HappyWindowFocused $Handle 250) { return $null }
    Invoke-HappyWindowPatternActivation $RootElement
    if (Wait-HappyWindowFocused $Handle 250) { return $null }
    [void][HappyDesktopWin32]::SetForegroundWindow($Handle)
    if (Wait-HappyWindowFocused $Handle 250) { return $null }
    "Windows refused to bring it to the front"
}

function Test-HappyTargetTookForeground([IntPtr]$Before, $Process) {
    $after = [HappyDesktopWin32]::GetForegroundWindow()
    if ($after -eq $Before) { return $false }
    $dialog = [IntPtr]::Zero
    [HappyDesktopWin32]::ControlProcessId($after, $Process.Id, $Process.TargetWindow, [ref]$dialog) -ne 0
}

function Test-HappyWindowFocused([IntPtr]$WindowHandle) {
    [HappyDesktopWin32]::GetForegroundWindow() -eq $WindowHandle
}

function Wait-HappyWindowFocused([IntPtr]$WindowHandle, [int]$TimeoutMilliseconds) {
    $stopwatch = [Diagnostics.Stopwatch]::StartNew()
    while ($stopwatch.ElapsedMilliseconds -lt $TimeoutMilliseconds) {
        if (Test-HappyWindowFocused $WindowHandle) { return $true }
        Start-Sleep -Milliseconds 50
    }
    Test-HappyWindowFocused $WindowHandle
}

function Assert-HappyKeyboardFocus([IntPtr]$WindowHandle, $Operation, $RestoreFailure = $null, $Process = $null) {
    if (Test-HappyWindowFocused $WindowHandle) { return }
    if ([bool]$Operation.restoreWindow) {
        $reason = if ($null -ne $RestoreFailure) { " ($RestoreFailure)" } else { "" }
        throw "window_not_focused: keyboard input requires the target window to be focused; restoreWindow was requested but the target window is still not focused$reason, so nothing was sent; ask the user to bring it forward or check desktop permissions"
    }
    $verb = ([string]$Operation.tool) -replace "_", "-"
    $alternative = if ($Operation.tool -in @("type_text", "paste_text")) {
        "To enter text in the background, use type-text --element-index <field> or set-value."
    } else {
        "To press a button in the background, click it with click --element-index; to enter text, use type-text --element-index <field>."
    }
    throw (New-HappyForegroundRefusal $Process "$verb sends keys, which go only to the window in front" $alternative "takes the user's keyboard")
}

# The foreground window when it is a dialog the target window owns and may take input; otherwise $null.
function Get-HappyForegroundDialog($Process) {
    $front = [HappyDesktopWin32]::GetForegroundWindow()
    $dialog = [IntPtr]::Zero
    [void][HappyDesktopWin32]::ControlProcessId($front, $Process.Id, $Process.TargetWindow, [ref]$dialog)
    if ($dialog -eq [IntPtr]::Zero -or $dialog -ne $front) { return $null }
    Assert-HappyWindowOwner $front $Process -PassThru
}

# The window keys for the target go to. Why: a modal dialog disables its owner, so the owner is never the foreground
# window while the dialog is open, and Return to confirm a file picker was refused even with the picker in front (#68322).
function Resolve-HappyKeyboardWindow($Process, [IntPtr]$WindowHandle, $RootElement, $Operation) {
    $dialog = Get-HappyForegroundDialog $Process
    if ($null -ne $dialog) { return $dialog }
    $failure = $null
    if ([bool]$Operation.restoreWindow) {
        $modal = [IntPtr]::Zero
        if (-not [HappyDesktopWin32]::IsWindowEnabled($WindowHandle)) {
            $modal = [HappyDesktopWin32]::FindOwnedDialog($WindowHandle, $Process.Id)
        }
        if ($modal -eq [IntPtr]::Zero) {
            $failure = Restore-HappyWindow $WindowHandle $RootElement
        } else {
            Assert-HappyWindowOwner $modal $Process
            $failure = Restore-HappyWindow $modal (Get-HappyRootElement $Process $modal)
            if ($null -eq $failure) { return $modal }
        }
    }
    Assert-HappyKeyboardFocus $WindowHandle $Operation $failure $Process
    $WindowHandle
}

# Raises the target for real mouse input, then returns its frame read after the raise (restoring moves it).
function Restore-HappyPointerWindow($Process, [IntPtr]$WindowHandle, $RootElement) {
    $failure = Restore-HappyWindow $WindowHandle $RootElement
    if ($null -ne $failure) {
        throw "window_not_focused: restoreWindow was requested but $(Get-HappyAppName $Process) did not come to the front ($failure); no pointer input was sent"
    }
    Get-HappyWindowFrame $WindowHandle $RootElement
}

function New-HappyForegroundRefusal($Process, [string]$Need, [string]$Alternative = "", [string]$Takes = "moves the user's pointer") {
    $hint = if ([string]::IsNullOrEmpty($Alternative)) { "" } else { " $Alternative" }
    "background_unavailable: $Need, which on Windows brings $(Get-HappyAppName $Process) to the front and $Takes; nothing was sent.$hint Ask the user before retrying with --restore-window."
}

function Get-HappyCursorPosition {
    $point = New-Object HappyDesktopWin32+POINT
    if ([HappyDesktopWin32]::GetCursorPos([ref]$point)) { return $point }
    $null
}

function Restore-HappyCursorPosition($Point) {
    if ($null -eq $Point) { return }
    # Why: injected input is handled asynchronously and apps read the live cursor while handling it (context menus, hover);
    # Windows gives no signal when they are done.
    Start-Sleep -Milliseconds 200
    [void][HappyDesktopWin32]::SetCursorPos($Point.X, $Point.Y)
}

function Get-HappyElementFrame($Element, $WindowFrame) {
    try {
        $bounds = $Element.Current.BoundingRectangle
        if ($bounds.IsEmpty) { return $null }
        if ($null -eq $WindowFrame) {
            return New-HappyFrame $bounds.X $bounds.Y $bounds.Width $bounds.Height
        }
        New-HappyFrame ($bounds.X - $WindowFrame.x) ($bounds.Y - $WindowFrame.y) $bounds.Width $bounds.Height
    } catch {
        $null
    }
}

function Get-HappyProperty($Element, [string]$Name) {
    try { [string]$Element.Current.$Name } catch { "" }
}

function Get-HappyRuntimeId($Element) {
    try { @($Element.GetRuntimeId()) } catch { @() }
}

function Test-HappySensitiveElement($Element) {
    try {
        # Password controls are always redacted, never returned through value/readback paths.
        if ($Element.Current.IsPassword -eq $true) { return $true }
    } catch {}
    $controlType = try { [string]$Element.Current.ControlType.ProgrammaticName } catch { "" }
    $parts = @(
        (Get-HappyProperty $Element "LocalizedControlType"),
        $controlType,
        (Get-HappyProperty $Element "Name"),
        (Get-HappyProperty $Element "AutomationId"),
        (Get-HappyProperty $Element "ClassName")
    )
    $haystack = (($parts -join " ") -replace "\s+", " ").ToLowerInvariant()
    foreach ($term in @("password", "passcode", "secret", "one-time code", "verification code")) {
        if ($haystack.Contains($term)) { return $true }
    }
    $haystack -match "(^|[^a-z0-9])pin([^a-z0-9]|$)"
}

function Get-HappyValueText($Element) {
    try {
        if (Test-HappySensitiveElement $Element) { return "[redacted]" }
        $pattern = $Element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
        $rawValue = $pattern.Current.Value
        $text = if ($null -eq $rawValue) { "" } else { [string]$rawValue }
        if ($text.Length -gt $TextLimit) { return $text.Substring(0, $TextLimit) + "..." }
        $text
    } catch {
        ""
    }
}

function Test-HappyNativeClass([string]$ClassName, [string]$BaseClass) {
    # Why: WinForms controls are superclasses named WindowsForms10.<BASE>.app..., and answer the base class's messages.
    $ClassName -match "^(?:WindowsForms\d+\.)?(?:$BaseClass)(?:\.|$)"
}

function Test-HappyEditClass([string]$ClassName) {
    # Why: user32 edits and RichEdit answer EM_ and WM_GETTEXT messages from other processes.
    Test-HappyNativeClass $ClassName "Edit|RichEdit\w*"
}

# Only for elements Get-HappyValueText left empty, so never a sensitive one (it answers "[redacted]" for those).
function Get-HappyEditValueText([IntPtr]$Handle) {
    # Why: the client-side edit proxy gives a multiline edit (Notepad's document) no ValuePattern, so its text is read directly.
    $text = [HappyDesktopWin32]::GetEditText($Handle, $TextLimit + 1)
    if ($null -eq $text) { return "" }
    if ($text.Length -gt $TextLimit) { return $text.Substring(0, $TextLimit) + "..." }
    $text
}

function Get-HappyNativeEdit($Element, $Process) {
    $className = Get-HappyProperty $Element "ClassName"
    if (-not (Test-HappyEditClass $className)) { return $null }
    $handle = try { [IntPtr][int64]$Element.Current.NativeWindowHandle } catch { [IntPtr]::Zero }
    if ($handle -eq [IntPtr]::Zero) { return $null }
    [pscustomobject]@{
        handle = $handle
        process = $Process
        rich = $className -match "RichEdit"
        sensitive = Test-HappySensitiveElement $Element
    }
}

function Assert-HappyWindowOwner([IntPtr]$Handle, $Process, [switch]$PassThru) {
    # Why: a window handle can be recycled for another process between the tree read and the message.
    $dialog = [IntPtr]::Zero
    $owner = [HappyDesktopWin32]::ControlProcessId($Handle, $Process.Id, $Process.TargetWindow, [ref]$dialog)
    if ($owner -eq 0) {
        throw "stale element: the control's window no longer belongs to the target app; run get-app-state again and use a fresh element index"
    }
    if ($dialog -ne [IntPtr]::Zero) {
        $dialogProcess = if ($owner -eq $Process.Id) { $Process } else { Get-Process -Id $owner -ErrorAction SilentlyContinue }
        if ($null -eq $dialogProcess) {
            throw "stale element: the dialog's process exited; run get-app-state again and use a fresh element index"
        }
        Assert-HappyProcessAllowed $dialogProcess ([HappyDesktopWin32]::GetWindowTitle($dialog))
        Assert-HappyInputAllowed $dialogProcess
        if ($PassThru) { return $dialog }
    }
}

# The owned dialog an element sits in, once it passes the blocked-app and elevation checks; $null when the element
# is in the target window itself or its window can't be told, which UI Automation actions never needed to know.
function Get-HappyElementDialog($Element, $Process) {
    # A UIA child without an HWND shares its nearest native ancestor's window.
    $current = $Element
    # Why: a walk limit only against a cycle; the tree renderer's depth limit skips unnamed panes, so it can't bound this.
    for ($step = 0; $null -ne $current -and $step -lt 256; $step++) {
        $control = try { [IntPtr][int64]$current.Current.NativeWindowHandle } catch { return $null }
        if ($control -ne [IntPtr]::Zero) {
            $dialog = [IntPtr]::Zero
            [void][HappyDesktopWin32]::ControlProcessId($control, $Process.Id, $Process.TargetWindow, [ref]$dialog)
            if ($dialog -eq [IntPtr]::Zero) { return $null }
            return Assert-HappyWindowOwner $control $Process -PassThru
        }
        $current = try { [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($current) } catch { $null }
    }
    $null
}

# The element's own window when it is a native control of BaseClass in the target app.
function Get-HappyNativeControl($Element, $Process, [string]$BaseClass) {
    if (-not (Test-HappyNativeClass (Get-HappyProperty $Element "ClassName") $BaseClass)) { return $null }
    $handle = try { [IntPtr][int64]$Element.Current.NativeWindowHandle } catch { [IntPtr]::Zero }
    if ($handle -eq [IntPtr]::Zero) { return $null }
    Assert-HappyWindowOwner $handle $Process
    $handle
}

function ConvertTo-HappyEditNewlines([string]$Text, [bool]$Collapse) {
    $normalized = $Text -replace "`r`n|`r", "`n"
    if ($Collapse) { return $normalized }
    $normalized -replace "`n", "`r`n"
}

function Invoke-HappyEditTextInsertion($Edit, [int]$Index, [string]$Text, [switch]$ReplaceAll) {
    Assert-HappyWindowOwner $Edit.handle $Edit.process
    $style = [HappyDesktopWin32]::GetWindowLong($Edit.handle, -16)
    if (($style -band 0x0800) -ne 0) { throw "element $Index text is not settable: the field is read-only" }
    $insert = ConvertTo-HappyEditNewlines $Text $false
    # RichEdit counts a line break as one character, even when readback returns CRLF.
    $normalized = if ($Edit.rich) { ConvertTo-HappyEditNewlines $Text $true } else { $insert }
    $before = if ($Edit.sensitive) { $null } else { [HappyDesktopWin32]::GetEditText($Edit.handle, $EditReadbackLimit) }
    $selection = if (-not $ReplaceAll) { [HappyDesktopWin32]::GetEditSelection($Edit.handle) }
    # Why: an edit cuts text past its EM_SETLIMITTEXT limit, which would leave a partial write; refuse it untouched instead.
    $limit = [HappyDesktopWin32]::SendControlMessage($Edit.handle, 0x00D5, [IntPtr]::Zero, [IntPtr]::Zero)
    if ($null -ne $limit -and $limit -gt 0) {
        $length = $normalized.Length
        if (-not $ReplaceAll) {
            # Why: a readback cut at the read limit holds only a prefix, so the field reports its own length then.
            $current = if ($null -ne $before -and $before.Length -lt $EditReadbackLimit) { (ConvertTo-HappyEditNewlines $before $Edit.rich).Length } else { [HappyDesktopWin32]::SendControlMessage($Edit.handle, 0x000E, [IntPtr]::Zero, [IntPtr]::Zero) }
            if ($null -ne $current) {
                $length += $current
                if ($null -ne $selection) { $length -= [Math]::Abs($selection[1] - $selection[0]) }
            }
        }
        if ($length -gt $limit) { throw "element $Index text is not settable: the result would be $length characters, past the field's $limit-character limit" }
    }
    Assert-HappyWindowOwner $Edit.handle $Edit.process
    if ($ReplaceAll) {
        # EM_REPLACESEL preserves multiline change notifications without focusing the edit.
        if ($null -eq [HappyDesktopWin32]::SendControlMessage($Edit.handle, 0x00B1, [IntPtr]::Zero, [IntPtr](-1))) {
            throw "window_not_responding: the text field did not answer in time; nothing was written"
        }
        Assert-HappyWindowOwner $Edit.handle $Edit.process
    }
    if (-not [HappyDesktopWin32]::ReplaceEditSelection($Edit.handle, $insert)) {
        throw "window_not_responding: the text field did not answer the insertion in time; the text may still land, so run get-app-state before retrying"
    }
    $action = [pscustomobject]@{ path = "accessibility"; actionName = "EM_REPLACESEL"; fallbackReason = $null; verification = [pscustomobject]@{ state = "unverified"; reason = "readback_unsupported" } }
    $after = if ($null -eq $before) { $null } else { [HappyDesktopWin32]::GetEditText($Edit.handle, $EditReadbackLimit) }
    # Why: a text past the read limit can't show the whole result, so it neither proves nor disproves the insertion.
    if ($null -eq $after -or $before.Length -ge $EditReadbackLimit -or $after.Length -ge $EditReadbackLimit) { return $action }
    $current = if ($Edit.rich) { ConvertTo-HappyEditNewlines $before $true } else { $before }
    $actual = if ($Edit.rich) { ConvertTo-HappyEditNewlines $after $true } else { $after }
    $expected = $null
    if ($ReplaceAll) {
        $expected = $normalized
    } elseif ($null -ne $selection -and [Math]::Max($selection[0], $selection[1]) -le $current.Length) {
        $start = [Math]::Min($selection[0], $selection[1])
        $end = [Math]::Max($selection[0], $selection[1])
        $expected = $current.Substring(0, $start) + $normalized + $current.Substring($end)
    }
    if ($null -ne $expected -and $actual -ceq $expected) {
        $action.verification = [pscustomobject]@{ state = "verified"; property = "elementText" }
    } elseif ($after -ceq $before) {
        throw "text_insertion_unconfirmed: element $Index did not change after the insertion; run get-app-state to check the field before retrying"
    } elseif ($null -ne $expected) {
        $action.verification = [pscustomobject]@{ state = "unverified"; reason = "text_mismatch" }
    }
    $action
}

function Set-HappyTextCaret($Element, [string]$Leading) {
    # Why: a ValuePattern write resets WPF's caret to the start, so the next insertion would land there.
    try {
        # Why: UIA moves by caret positions, which keep a surrogate pair, a combining sequence and a CRLF together.
        $positions = (New-Object Globalization.StringInfo $Leading).LengthInTextElements - ([regex]::Matches($Leading, "`r`n")).Count
        $start = [Windows.Automation.Text.TextPatternRangeEndpoint]::Start
        $end = [Windows.Automation.Text.TextPatternRangeEndpoint]::End
        $leadingRange = $Element.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern).DocumentRange.Clone()
        $leadingRange.MoveEndpointByRange($end, $leadingRange, $start)
        [void]$leadingRange.MoveEndpointByUnit($end, [Windows.Automation.Text.TextUnit]::Character, $positions)
        # Why: a provider that counts positions differently would put the caret elsewhere, so only a confirmed prefix moves it.
        if ($leadingRange.GetText(-1) -cne $Leading) { return }
        $leadingRange.MoveEndpointByRange($start, $leadingRange, $end)
        $leadingRange.Select()
    } catch {}
}

function Get-HappyTextSelectionOffsets($Element) {
    try {
        $text = $Element.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern)
        $ranges = @($text.GetSelection())
        if ($ranges.Count -ne 1) { return $null }
        $leading = $text.DocumentRange.Clone()
        $leading.MoveEndpointByRange([Windows.Automation.Text.TextPatternRangeEndpoint]::End, $ranges[0], [Windows.Automation.Text.TextPatternRangeEndpoint]::Start)
        $start = $leading.GetText(-1).Length
        @($start, ($start + $ranges[0].GetText(-1).Length))
    } catch {
        $null
    }
}

function Invoke-HappyValueTextInsertion($Element, [int]$Index, [string]$Text) {
    $pattern = try { $Element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern) } catch { $null }
    if ($null -eq $pattern) { return $null }
    if ($pattern.Current.IsReadOnly) { throw "element $Index text is not settable: the field is read-only" }
    # Why: Chromium applies a value write as replaced inner text, which editors with their own model miss or revert.
    if ((Get-HappyProperty $Element "FrameworkId") -eq "Chrome") { return $null }
    if (Test-HappySensitiveElement $Element) {
        throw "element $Index text is not settable at its caret: it is a password field, whose text can't be read; use set-value to replace it"
    }
    $current = [string]$pattern.Current.Value
    $selection = Get-HappyTextSelectionOffsets $Element
    # Why: without a readable selection the caret is unknown; appending matches macOS's default insertion point.
    if ($null -eq $selection -or $selection[1] -gt $current.Length) { $selection = @($current.Length, $current.Length) }
    $next = $current.Substring(0, $selection[0]) + $Text + $current.Substring($selection[1])
    $pattern.SetValue($next)
    # Why: Chromium applies the write asynchronously, so poll briefly like the range readback.
    $stopwatch = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $actual = try { [string]$pattern.Current.Value } catch { $null }
        if ($actual -ceq $next -or $stopwatch.ElapsedMilliseconds -ge 500) { break }
        Start-Sleep -Milliseconds 25
    }
    if ($actual -ceq $next) { Set-HappyTextCaret $Element ($current.Substring(0, $selection[0]) + $Text) }
    $verification = if ($actual -ceq $next) {
        [pscustomobject]@{ state = "verified"; property = "elementText" }
    } elseif ($null -eq $actual) {
        [pscustomobject]@{ state = "unverified"; reason = "readback_unsupported" }
    } elseif ($actual -ceq $current) {
        [pscustomobject]@{ state = "unverified"; reason = "accessibility_action_unasserted" }
    } else {
        [pscustomobject]@{ state = "unverified"; reason = "text_mismatch" }
    }
    [pscustomobject]@{ path = "accessibility"; actionName = "setValue"; fallbackReason = $null; verification = $verification }
}

function Test-HappyTextPatternReadOnly($Element) {
    try {
        $range = $Element.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern).DocumentRange
        $range.GetAttributeValue([Windows.Automation.TextPattern]::IsReadOnlyAttribute) -eq $true
    } catch {
        $false
    }
}

function Invoke-HappyElementTextInsertion($Element, $Record, $Process, [IntPtr]$WindowHandle, $RootElement, $Operation, [string]$Text) {
    if ($null -eq $Element) {
        throw "stale element: element $($Record.index) is gone; run get-app-state again and use a fresh element index"
    }
    $index = [int]$Record.index
    # Why: edit messages bypass a disabled field's lock, which set-value's UI Automation write honours.
    if (Test-HappyElementDisabled $Element) { throw "element $index text is not settable: the field is disabled" }
    $edit = Get-HappyNativeEdit $Element $Process
    if ($null -ne $edit) { return Invoke-HappyEditTextInsertion $edit $index $Text }
    # Why: list and tree items also take ValuePattern, where a write renames them rather than typing.
    $controlType = try { [string]$Element.Current.ControlType.ProgrammaticName } catch { "" }
    if ($controlType -notin @("ControlType.Edit", "ControlType.Document")) {
        throw "element $index text is not settable: it is not a text field"
    }
    $action = Invoke-HappyValueTextInsertion $Element $index $Text
    if ($null -ne $action) { return $action }
    # Why: a read-only document with no ValuePattern (WPF RichTextBox) says so only through TextPattern; keys would do nothing.
    if (Test-HappyTextPatternReadOnly $Element) { throw "element $index text is not settable: the field is read-only" }
    if (-not [bool]$Operation.restoreWindow) {
        throw (New-HappyForegroundRefusal $Process "element $index accepts text only as keys, which go only to the window in front" "" "takes the user's keyboard")
    }
    $failure = Restore-HappyWindow $WindowHandle $RootElement
    Assert-HappyKeyboardFocus $WindowHandle $Operation $failure $Process
    try { $Element.SetFocus() } catch {
        throw "window_not_focused: element $index did not take keyboard focus; no text was sent"
    }
    Send-HappyText $WindowHandle $Text
    [pscustomobject]@{ path = "synthetic"; actionName = "typeText"; fallbackReason = "actionUnsupported"; verification = [pscustomobject]@{ state = "unverified"; reason = "synthetic_input" } }
}

function Get-HappyRangeValueText($Element) {
    try {
        $pattern = $Element.GetCurrentPattern([Windows.Automation.RangeValuePattern]::Pattern)
        ([double]$pattern.Current.Value).ToString([Globalization.CultureInfo]::InvariantCulture)
    } catch {
        ""
    }
}

function Test-HappyRangeValueWritable($Element) {
    try {
        -not $Element.GetCurrentPattern([Windows.Automation.RangeValuePattern]::Pattern).Current.IsReadOnly
    } catch {
        $false
    }
}

function Get-HappyExpandCollapseActions($Element) {
    try {
        $state = $Element.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern).Current.ExpandCollapseState
    } catch {
        return @()
    }
    switch ($state) {
        ([Windows.Automation.ExpandCollapseState]::Collapsed) { return @("Expand") }
        ([Windows.Automation.ExpandCollapseState]::Expanded) { return @("Collapse") }
        ([Windows.Automation.ExpandCollapseState]::PartiallyExpanded) { return @("Expand", "Collapse") }
    }
    @()
}

# A check box or switch as on, off or mixed; empty when the element has no toggle state.
function Get-HappyToggleState($Element) {
    try {
        $state = $Element.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState
    } catch {
        return ""
    }
    switch ($state) {
        ([Windows.Automation.ToggleState]::On) { return "on" }
        ([Windows.Automation.ToggleState]::Off) { return "off" }
        ([Windows.Automation.ToggleState]::Indeterminate) { return "mixed" }
    }
    ""
}

# Why: Invoke and Toggle return without error whether or not the control changed, so its state reading back
# changed is what verifies the press; the app can apply it a moment after the call returns.
function Add-HappyToggleVerification($Action, $Element, [string]$Before) {
    if ([string]::IsNullOrEmpty($Before)) { return }
    $deadline = [DateTime]::UtcNow.AddMilliseconds(300)
    while ($true) {
        $after = Get-HappyToggleState $Element
        if (-not [string]::IsNullOrEmpty($after) -and $after -ne $Before) {
            $Action | Add-Member -NotePropertyName verification -NotePropertyValue ([pscustomobject]@{ state = "verified"; property = "value" })
            return
        }
        if ([DateTime]::UtcNow -ge $deadline) { return }
        Start-Sleep -Milliseconds 25
    }
}

function Get-HappyActions($Element, $Patterns = $null) {
    if ($null -eq $Patterns) { $Patterns = @($Element.GetSupportedPatterns()) }
    $actions = New-Object System.Collections.Generic.List[string]
    foreach ($pattern in $Patterns) {
        $name = [string]$pattern.ProgrammaticName
        if ($name -like "InvokePatternIdentifiers.Pattern") { $actions.Add("Invoke") }
        elseif ($name -like "TogglePatternIdentifiers.Pattern") { $actions.Add("Toggle") }
        elseif ($name -like "SelectionItemPatternIdentifiers.Pattern") { $actions.Add("Select") }
        elseif ($name -like "ScrollPatternIdentifiers.Pattern") { $actions.Add("Scroll") }
        elseif ($name -like "ValuePatternIdentifiers.Pattern") { $actions.Add("SetValue") }
        elseif ($name -like "RangeValuePatternIdentifiers.Pattern") { if (Test-HappyRangeValueWritable $Element) { $actions.Add("SetValue") } }
        elseif ($name -like "ExpandCollapsePatternIdentifiers.Pattern") { foreach ($action in @(Get-HappyExpandCollapseActions $Element)) { $actions.Add($action) } }
        elseif ($name -like "ScrollItemPatternIdentifiers.Pattern") { $actions.Add("ScrollToVisible") }
    }
    @($actions | Select-Object -Unique)
}

function Get-HappyMeaningfulActions($Actions) {
    $noisy = @("Invoke", "ScrollToVisible", "ShowMenu")
    @($Actions | Where-Object { $noisy -notcontains $_ })
}

function Format-HappySnapshotText([string]$Text) {
    if ([string]::IsNullOrWhiteSpace($Text)) { return "" }
    (($Text -replace "\s+", " ").Trim())
}

function Format-HappyValueSegment([string]$RoleKey, [string]$Title, [string]$Value) {
    $clean = Format-HappySnapshotText $Value
    if ([string]::IsNullOrWhiteSpace($clean) -or $clean -eq $Title) { return "" }
    if ($RoleKey -eq "heading" -and $clean -match "^\d+$") { return "" }
    if ($RoleKey -in @("text", "edit", "document", "scroll bar", "progress bar")) {
        return " $clean"
    }
    ", Value: $clean"
}

function Test-HappySuppressChildren([string]$RoleKey, [string]$Title, [string]$Value, [string]$Summary) {
    $hasCompactLabel = -not [string]::IsNullOrWhiteSpace($Title) -or -not [string]::IsNullOrWhiteSpace((Format-HappySnapshotText $Value)) -or -not [string]::IsNullOrWhiteSpace((Format-HappySnapshotText $Summary))
    $hasCompactLabel -and $RoleKey -in @(
        "button",
        "check box",
        "combo box",
        "heading",
        "hyperlink",
        "link",
        "menu item",
        "radio button",
        "tab item"
    )
}

function Get-HappyTextSnippets($Element, [int]$Limit = 6, [int]$MaxDepth = 3) {
    $values = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.HashSet[string]

    function Visit-HappyText($Node, [int]$Depth) {
        if ($values.Count -ge $Limit -or $Depth -gt $MaxDepth) { return }
        $role = try { [string]$Node.Current.LocalizedControlType } catch { "" }
        if ($role -match "text|link|label") {
            foreach ($raw in @((Get-HappyProperty $Node "Name"), (Get-HappyValueText $Node))) {
                $value = (($raw -replace "\s+", " ").Trim())
                if (-not [string]::IsNullOrWhiteSpace($value) -and $seen.Add($value)) {
                    if ($value.Length -gt 80) { $value = $value.Substring(0, 80) + "..." }
                    $values.Add($value)
                    if ($values.Count -ge $Limit) { return }
                }
            }
        }
        try {
            $children = $Node.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
            for ($i = 0; $i -lt $children.Count; $i++) {
                Visit-HappyText $children.Item($i) ($Depth + 1)
                if ($values.Count -ge $Limit) { return }
            }
        } catch {}
    }

    Visit-HappyText $Element 0
    @($values.ToArray())
}

function Test-HappyPlainTextSubtree($Element, [int]$MaxDepth = 4) {
    $script:sawHappyText = $false
    $allowed = @("pane", "group", "custom", "unknown", "text", "link", "image")

    function Visit-HappyPlainText($Node, [int]$Depth) {
        if ($Depth -gt $MaxDepth) { return $false }
        $role = try { [string]$Node.Current.LocalizedControlType } catch { "" }
        $roleKey = $role.ToLowerInvariant()
        if ($allowed -notcontains $roleKey) { return $false }
        if ($roleKey -match "text|link") { $script:sawHappyText = $true }
        if (@(Get-HappyMeaningfulActions @(Get-HappyActions $Node)).Count -gt 0) { return $false }
        try {
            $children = $Node.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
            for ($i = 0; $i -lt $children.Count; $i++) {
                if (-not (Visit-HappyPlainText $children.Item($i) ($Depth + 1))) { return $false }
            }
        } catch {}
        return $true
    }

    (Visit-HappyPlainText $Element 0) -and $script:sawHappyText
}

# The managed UIA proxy can report BS_SPLITBUTTON and BS_DEFSPLITBUTTON as a pane without Invoke.
function Test-HappyNativeSplitButton([string]$ClassName, [IntPtr]$Handle) {
    $ClassName -eq "Button" -and $Handle -ne [IntPtr]::Zero -and
        ([HappyDesktopWin32]::GetWindowLong($Handle, -16) -band 0xF) -in @(0xC, 0xD)
}

function New-HappyElementRecord($Element, [int]$Index, $WindowFrame) {
    $controlType = try { [string]$Element.Current.ControlType.ProgrammaticName } catch { "" }
    $nativeWindowHandle = try { [int64]$Element.Current.NativeWindowHandle } catch { 0 }
    $className = Get-HappyProperty $Element "ClassName"
    $patterns = @($Element.GetSupportedPatterns())
    if (Test-HappyNativeSplitButton $className ([IntPtr]$nativeWindowHandle)) {
        $controlType = "ControlType.SplitButton"
    }
    $value = Get-HappyValueText $Element
    if ([string]::IsNullOrEmpty($value) -and $patterns -contains [Windows.Automation.RangeValuePattern]::Pattern) {
        $value = Get-HappyRangeValueText $Element
    }
    if ([string]::IsNullOrEmpty($value) -and $nativeWindowHandle -ne 0 -and (Test-HappyEditClass $className) -and -not (Test-HappySensitiveElement $Element)) {
        $value = Get-HappyEditValueText ([IntPtr]$nativeWindowHandle)
    }
    if (Test-HappySensitiveElement $Element) { $value = "[redacted]" }
    [pscustomobject]@{
        index = $Index
        runtimeId = @(Get-HappyRuntimeId $Element)
        automationId = Get-HappyProperty $Element "AutomationId"
        name = Get-HappyProperty $Element "Name"
        controlType = $controlType
        localizedControlType = if ($controlType -eq "ControlType.SplitButton") { "button" } else { Get-HappyProperty $Element "LocalizedControlType" }
        className = $className
        value = $value
        toggleState = if ($patterns -contains [Windows.Automation.TogglePattern]::Pattern) { Get-HappyToggleState $Element } else { "" }
        isSelected = Test-HappyElementSelected $Element
        isDisabled = Test-HappyElementDisabled $Element
        nativeWindowHandle = $nativeWindowHandle
        frame = Get-HappyElementFrame $Element $WindowFrame
        actions = @(Get-HappyActions $Element $patterns)
    }
}

function Test-HappyElementDisabled($Element) {
    try { return -not [bool]$Element.Current.IsEnabled } catch { return $false }
}

function Test-HappyElementSelected($Element) {
    try {
        $pattern = $Element.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
        return [bool]$pattern.Current.IsSelected
    } catch {
        return $false
    }
}

function Render-HappyTree($RootElement, $WindowFrame, [bool]$CompactBrowserTabs = $false) {
    $records = New-Object System.Collections.Generic.List[object]
    $lines = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.HashSet[string]
    $truncation = [pscustomobject]@{
        truncated = $false
        maxNodes = $MaxNodes
        maxDepth = $MaxDepth
        maxDepthReached = $false
    }
    # Tab compaction shrinks records mid-walk, so $records.Count would reuse retained indexes.
    $nextIndex = [ref]0

    function Visit-HappyChildren($Children, [int]$Depth) {
        for ($i = 0; $i -lt $Children.Count; $i++) {
            if ($records.Count -ge $MaxNodes -or $Depth -gt $MaxDepth) {
                $truncation.truncated = $true
                if ($Depth -gt $MaxDepth) { $truncation.maxDepthReached = $true }
                # Marks where the walk stopped, so the agent can read that parent's subtree by index.
                $lines.Add(("`t" * $Depth) + "... $($Children.Count - $i) more not shown (snapshot limit)")
                return
            }
            Visit-HappyNode $Children.Item($i) $Depth
        }
    }

    function Visit-HappyNode($Node, [int]$Depth) {
        $identity = try { (@($Node.GetRuntimeId()) -join ".") } catch { [Guid]::NewGuid().ToString() }
        if (-not $seen.Add($identity)) { return }

        $record = New-HappyElementRecord $Node $nextIndex.Value $WindowFrame
        $children = @()
        try {
            $children = @($Node.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition))
        } catch {}
        $meaningfulActions = @(Get-HappyMeaningfulActions $record.actions)
        $title = if ([string]::IsNullOrWhiteSpace($record.name)) { $record.automationId } else { $record.name }
        $role = if ([string]::IsNullOrWhiteSpace($record.localizedControlType)) { $record.controlType } else { $record.localizedControlType }
        $roleKey = $role.ToLowerInvariant()
        $genericSummary = $null
        if (($roleKey -in @("pane", "group", "custom", "unknown")) -and [string]::IsNullOrWhiteSpace($title) -and [string]::IsNullOrWhiteSpace($record.value)) {
            $snippets = @(Get-HappyTextSnippets $Node 8 4)
            if ($snippets.Count -ge 2 -and (Test-HappyPlainTextSubtree $Node)) {
                $genericSummary = ($snippets -join " ")
            }
        }
        if (($roleKey -in @("pane", "group", "custom", "unknown")) -and [string]::IsNullOrWhiteSpace($title) -and [string]::IsNullOrWhiteSpace($record.value) -and $meaningfulActions.Count -eq 0 -and $null -eq $genericSummary -and $children.Count -le 1) {
            Visit-HappyChildren $children $Depth
            return
        }

        $records.Add($record)
        $nextIndex.Value++

        $traits = if ($record.isDisabled) { " (disabled)" } else { "" }
        $line = "$($record.index) $role$traits $(Format-HappySnapshotText $title)".TrimEnd()
        $line += Format-HappyValueSegment $roleKey $title $record.value
        # Why: a check box or switch publishes its state only through TogglePattern; without it the line read the same on and off (#67862).
        if (-not [string]::IsNullOrEmpty($record.toggleState) -and [string]::IsNullOrWhiteSpace($record.value)) {
            $line += ", Value: $($record.toggleState)"
        }
        if (-not [string]::IsNullOrWhiteSpace($genericSummary) -and $genericSummary -ne $title) {
            $line += ", Text: " + (Format-HappySnapshotText $genericSummary)
        } elseif ($roleKey -in @("row", "data item", "list item")) {
            $rowSummary = @((Get-HappyTextSnippets $Node 6 3)) -join " "
            if (-not [string]::IsNullOrWhiteSpace($rowSummary) -and $rowSummary -ne $title) {
                $line += ", Text: " + (Format-HappySnapshotText $rowSummary)
            }
        }
        if ($record.controlType -eq "ControlType.SplitButton" -and $record.actions -contains "Invoke") {
            $line += ", Primary Action: Invoke"
        }
        if ($meaningfulActions.Count -gt 0) {
            $line += ", Secondary Actions: " + ($meaningfulActions -join ", ")
        }
        $lines.Add(("`t" * $Depth) + $line)

        if (-not [string]::IsNullOrWhiteSpace($genericSummary) -or (Test-HappySuppressChildren $roleKey $title $record.value $genericSummary)) { return }
        $childLineStart = $lines.Count
        Visit-HappyChildren $children ($Depth + 1)
        if ($CompactBrowserTabs) {
            Compress-HappyRenderedBrowserTabs $records $lines $childLineStart ($Depth + 1)
        }
    }

    Visit-HappyNode $RootElement 0
    [pscustomobject]@{ elements = @($records.ToArray()); lines = @($lines.ToArray()); truncation = $truncation }
}

function Compress-HappyRenderedBrowserTabs($Records, $Lines, [int]$StartLine, [int]$Depth) {
    $tabLineIndexes = New-Object System.Collections.Generic.List[int]
    for ($lineIndex = $StartLine; $lineIndex -lt $Lines.Count; $lineIndex++) {
        if (Test-HappyDirectRenderedBrowserTabLine ([string]$Lines[$lineIndex]) $Depth) {
            $tabLineIndexes.Add($lineIndex)
        }
    }
    if ($tabLineIndexes.Count -lt 10) { return }

    $recordsByIndex = @{}
    foreach ($record in @($Records.ToArray())) {
        $recordsByIndex[[int]$record.index] = $record
    }
    $activeLineIndexes = New-Object System.Collections.Generic.HashSet[int]
    foreach ($lineIndex in $tabLineIndexes) {
        if (Test-HappyActiveRenderedBrowserTabLine ([string]$Lines[$lineIndex]) $Depth $recordsByIndex) {
            [void]$activeLineIndexes.Add($lineIndex)
        }
    }
    if ($activeLineIndexes.Count -eq 0) { return }

    $omittedRecordIndexes = New-Object System.Collections.Generic.HashSet[int]
    $omittedCount = 0
    $insertionIndex = $tabLineIndexes[0]
    for ($i = $tabLineIndexes.Count - 1; $i -ge 0; $i--) {
        $lineIndex = $tabLineIndexes[$i]
        if ($activeLineIndexes.Contains($lineIndex)) { continue }
        $recordIndex = Get-HappyRenderedElementIndex ([string]$Lines[$lineIndex]) $Depth
        if ($null -ne $recordIndex) {
            [void]$omittedRecordIndexes.Add([int]$recordIndex)
        }
        $Lines.RemoveAt($lineIndex)
        $omittedCount++
    }
    if ($omittedCount -le 0) { return }
    for ($recordIndex = $Records.Count - 1; $recordIndex -ge 0; $recordIndex--) {
        if ($omittedRecordIndexes.Contains([int]$Records[$recordIndex].index)) {
            $Records.RemoveAt($recordIndex)
        }
    }
    $Lines.Insert($insertionIndex, (("`t" * $Depth) + "... $omittedCount inactive browser tabs omitted"))
}

function Test-HappyDirectRenderedBrowserTabLine([string]$Line, [int]$Depth) {
    $indent = "`t" * $Depth
    if (-not $Line.StartsWith($indent)) { return $false }
    $text = $Line.Substring($indent.Length)
    if ($text.StartsWith("`t")) { return $false }
    $text -match "^\d+ (page tab|tab item|tab)($|[ \(,])"
}

function Test-HappyActiveRenderedBrowserTabLine([string]$Line, [int]$Depth, $RecordsByIndex) {
    if ($Line.Contains("(selected")) { return $true }
    $recordIndex = Get-HappyRenderedElementIndex $Line $Depth
    if ($null -eq $recordIndex -or -not $RecordsByIndex.ContainsKey([int]$recordIndex)) { return $false }
    $record = $RecordsByIndex[[int]$recordIndex]
    [bool]$record.isSelected -or (Format-HappySnapshotText $record.value) -eq "1"
}

function Get-HappyRenderedElementIndex([string]$Line, [int]$Depth) {
    $text = $Line.Substring(("`t" * $Depth).Length)
    if ($text -match "^(\d+)") { return [int]$Matches[1] }
    $null
}

function ConvertTo-HappyImageBytes([System.Drawing.Image]$Image, [string]$Format) {
    $stream = $null
    $parameters = $null
    try {
        $stream = New-Object System.IO.MemoryStream
        if ($Format -eq "jpeg") {
            $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
                Where-Object { $_.FormatID -eq [System.Drawing.Imaging.ImageFormat]::Jpeg.Guid } |
                Select-Object -First 1
            $parameters = New-Object System.Drawing.Imaging.EncoderParameters 1
            $parameters.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]$JpegScreenshotQuality)
            $Image.Save($stream, $codec, $parameters)
        } else {
            $Image.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
        }
        return ,$stream.ToArray()
    } finally {
        if ($null -ne $parameters) { $parameters.Dispose() }
        if ($null -ne $stream) { $stream.Dispose() }
    }
}

# The size and format the caller asked for; a value the RPC layer would refuse is ignored.
function Get-HappyScreenshotRequest($Operation) {
    $request = [pscustomobject]@{ format = "png"; maxScale = $null; maxEdge = $null }
    $format = if ($null -ne $Operation.screenshotFormat) { [string]$Operation.screenshotFormat } else { [string]$Operation.format }
    if ($format -eq "jpeg") { $request.format = "jpeg" }
    $pairs = @(
        @("screenshotScale", "maxScale"),
        @("scale", "maxScale"),
        @("screenshotMaxEdge", "maxEdge"),
        @("maxEdge", "maxEdge"),
        @("maxSize", "maxEdge")
    )
    foreach ($pair in $pairs) {
        $value = $Operation.($pair[0])
        if (($value -is [int] -or $value -is [long] -or $value -is [double] -or $value -is [decimal]) -and [double]$value -gt 0 -and -not [double]::IsInfinity([double]$value)) {
            $existing = $request.($pair[1])
            $request.($pair[1]) = if ($null -eq $existing) { [double]$value } else { [Math]::Min($existing, [double]$value) }
        }
    }
    $request
}

function New-HappyScreenshotPayload([byte[]]$Bytes, [string]$Format, [int]$Width, [int]$Height, [double]$Scale) {
    $encoded = [Convert]::ToBase64String($Bytes)
    [pscustomobject]@{
        base64 = $encoded
        dataBase64 = $encoded
        format = $Format
        mimeType = if ($Format -eq "jpeg") { "image/jpeg" } else { "image/png" }
        width = $Width
        height = $Height
        scale = $Scale
    }
}

function Resize-HappyBitmap([System.Drawing.Bitmap]$Source, [int]$Width, [int]$Height) {
    $resized = $null
    $graphics = $null
    try {
        $resized = New-Object System.Drawing.Bitmap $Width, $Height
        $graphics = [System.Drawing.Graphics]::FromImage($resized)
        $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Bilinear
        $graphics.DrawImage($Source, 0, 0, $Width, $Height)
        $result = $resized
        $resized = $null
        return $result
    } finally {
        if ($null -ne $graphics) { $graphics.Dispose() }
        if ($null -ne $resized) { $resized.Dispose() }
    }
}

function Get-HappyBoundedScreenshotPayload([System.Drawing.Bitmap]$Bitmap, $Request) {
    $originalWidth = [int][Math]::Max(1, $Bitmap.Width)
    $originalHeight = [int][Math]::Max(1, $Bitmap.Height)
    $longEdge = [double][Math]::Max($originalWidth, $originalHeight)
    # Captures here are one pixel per window coordinate, so the scale cap is the resize factor itself.
    $requested = 1.0
    if ($null -ne $Request.maxScale) { $requested = [Math]::Min($requested, $Request.maxScale) }
    if ($null -ne $Request.maxEdge) { $requested = [Math]::Min($requested, $Request.maxEdge / $longEdge) }

    # Why: screenshots cross process boundaries as base64 in JSON; after the requested size, cap noisy
    # large-window payloads to match the macOS provider's memory bounds.
    $scales = New-Object System.Collections.Generic.List[double]
    $scales.Add($requested)
    $scale = [Math]::Min($requested, $MaxScreenshotEdge / $longEdge)
    while ($scale -ge $MinScreenshotScale) {
        $scales.Add($scale)
        $scale *= $ScreenshotScaleStep
    }

    $tried = $null
    foreach ($candidateScale in $scales) {
        # Rounds down, so a requested scale or edge is a ceiling; the epsilon keeps an exact product such as 0.5 x 200 whole.
        $width = [int][Math]::Max(1, [Math]::Floor($originalWidth * $candidateScale + 1e-9))
        $height = [int][Math]::Max(1, [Math]::Floor($originalHeight * $candidateScale + 1e-9))
        if ("${width}x${height}" -eq $tried) { continue }
        $tried = "${width}x${height}"

        $resized = $null
        try {
            $image = $Bitmap
            if ($width -ne $originalWidth -or $height -ne $originalHeight) {
                $resized = Resize-HappyBitmap $Bitmap $width $height
                $image = $resized
            }
            $candidateBytes = ConvertTo-HappyImageBytes $image $Request.format
            if ($candidateBytes.Length -le $MaxScreenshotPngBytes) {
                return New-HappyScreenshotPayload $candidateBytes $Request.format $width $height ($width / [double]$originalWidth)
            }
        } finally {
            if ($null -ne $resized) { $resized.Dispose() }
        }
    }

    [pscustomobject]@{
        error = [pscustomobject]@{
            code = "screenshot_failed"
            message = "screenshot exceeded the computer-use payload cap after downscaling; retry with --no-screenshot or target a smaller window"
        }
    }
}

function Get-HappyScreenshot($ScreenshotRequest, $WindowFrame, [IntPtr]$WindowHandle) {
    if ($null -eq $ScreenshotRequest -or $null -eq $WindowFrame) { return $null }
    $bitmap = $null
    try {
        $width = [int][Math]::Max(1, [Math]::Round($WindowFrame.width))
        $height = [int][Math]::Max(1, [Math]::Round($WindowFrame.height))
        $bitmap = [HappyDesktopWin32]::CaptureWindow($WindowHandle, $width, $height, $WindowResponseTimeoutMilliseconds)
        if ($null -eq $bitmap) {
            # Screen copy shows whatever is on top, so it is only the fallback for windows that render blank.
            $bitmap = [HappyDesktopWin32]::CaptureScreenRegion([int][Math]::Round($WindowFrame.x), [int][Math]::Round($WindowFrame.y), $width, $height)
        }
        if ($null -eq $bitmap) { return $null }
        Get-HappyBoundedScreenshotPayload $bitmap $ScreenshotRequest
    } catch {
        $null
    } finally {
        if ($null -ne $bitmap) { $bitmap.Dispose() }
    }
}

function Resolve-HappyDisplayBounds($Operation) {
    $screens = @([System.Windows.Forms.Screen]::AllScreens)
    if ($screens.Count -eq 0) { throw "screenshot_failed: no display is available" }
    $raw = $null
    foreach ($key in @("displayId", "display_id", "display", "screenIndex", "screen")) {
        if ($null -ne $Operation.$key -and -not [string]::IsNullOrWhiteSpace([string]$Operation.$key)) {
            $raw = [string]$Operation.$key
            break
        }
    }
    if ([string]::IsNullOrWhiteSpace($raw) -or $raw.Trim().ToLowerInvariant() -eq "primary") {
        return [pscustomobject]@{ id = [string][System.Windows.Forms.Screen]::PrimaryScreen.DeviceName; bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds }
    }
    $needle = $raw.Trim()
    $byName = $screens | Where-Object { $_.DeviceName -ieq $needle } | Select-Object -First 1
    if ($null -ne $byName) {
        return [pscustomobject]@{ id = [string]$byName.DeviceName; bounds = $byName.Bounds }
    }
    $numericText = $needle -replace "^display:", ""
    $index = 0
    if ([int]::TryParse($numericText, [ref]$index)) {
        if ($index -ge 0 -and $index -lt $screens.Count) {
            return [pscustomobject]@{ id = [string]$screens[$index].DeviceName; bounds = $screens[$index].Bounds }
        }
        if ($index -ge 1 -and $index -le $screens.Count) {
            return [pscustomobject]@{ id = [string]$screens[$index - 1].DeviceName; bounds = $screens[$index - 1].Bounds }
        }
    }
    throw "display_not_found: display '$raw' is not available; omit displayId or pass primary"
}

function Get-HappyDisplayCapture($Operation, $Request) {
    $display = Resolve-HappyDisplayBounds $Operation
    $bounds = $display.bounds
    if ($bounds.Width -le 0 -or $bounds.Height -le 0) {
        throw "screenshot_failed: display '$($display.id)' has invalid bounds"
    }
    $bitmap = [HappyDesktopWin32]::CaptureScreenRegion([int]$bounds.X, [int]$bounds.Y, [int]$bounds.Width, [int]$bounds.Height)
    if ($null -eq $bitmap) {
        throw "screenshot_failed: display capture returned no image for '$($display.id)'"
    }
    try {
        $payload = Get-HappyBoundedScreenshotPayload $bitmap $Request
        if ($null -ne $payload.error) {
            throw "$($payload.error.code): $($payload.error.message)"
        }
        $payload | Add-Member -NotePropertyName displayId -NotePropertyValue $display.id
        $payload
    } finally {
        $bitmap.Dispose()
    }
}

function New-HappySnapshot([string]$Query, $ScreenshotRequest, $WindowId = $null, $WindowIndex = $null, [bool]$RestoreWindow = $false, $TreeRoot = $null) {
    $process = Find-HappyProcess $Query
    $handle = Resolve-HappyTargetWindow $process $WindowId $WindowIndex
    # Root first: its hang probe must run before ShowWindow, which blocks on a hung window.
    $root = Get-HappyRootElement $process $handle
    # Why: observation works behind other windows, so a refused raise still returns the snapshot.
    if ($RestoreWindow) { [void](Restore-HappyWindow $handle $root) }
    $windowFrame = Get-HappyWindowFrame $handle $root
    $walkRoot = $root
    if ($null -ne $TreeRoot) {
        $walkRoot = Find-HappyElement $root $TreeRoot
        if ($null -eq $walkRoot) {
            throw "stale element: element $($TreeRoot.index) is gone; run get-app-state again and use a fresh element index"
        }
    }
    $tree = Render-HappyTree $walkRoot $windowFrame (Test-HappyBrowserProcess $process)
    $screenshot = Get-HappyScreenshot $ScreenshotRequest $windowFrame $handle

    [pscustomobject]@{
        snapshotId = [guid]::NewGuid().ToString()
        app = New-HappyAppRecord $process
        windowTitle = [HappyDesktopWin32]::GetWindowTitle($handle)
        windowId = [int64]$handle
        windowBounds = $windowFrame
        screenshotBase64 = if ($null -ne $screenshot) { $screenshot.base64 } else { $null }
        screenshotFormat = if ($null -ne $screenshot) { $screenshot.format } else { $null }
        screenshotWidth = if ($null -ne $screenshot) { $screenshot.width } else { $null }
        screenshotHeight = if ($null -ne $screenshot) { $screenshot.height } else { $null }
        screenshotScale = if ($null -ne $screenshot) { $screenshot.scale } else { $null }
        screenshotError = if ($null -ne $screenshot) { $screenshot.error } else { $null }
        coordinateSpace = "window"
        truncation = $tree.truncation
        treeLines = @($tree.lines)
        focusedSummary = $null
        focusedElementId = $null
        selectedText = $null
        elements = @($tree.elements)
    }
}

function Get-HappyAppList {
    @(Get-HappyWindowProcesses | ForEach-Object {
        New-HappyAppRecord $_
    })
}

function Get-HappyWindowList([string]$Query) {
    $process = Find-HappyProcess $Query
    $handle = Resolve-HappyTargetWindow $process $null $null
    $root = Get-HappyRootElement $process $handle
    $windowFrame = Get-HappyWindowFrame $handle $root
    $x = $null
    $y = $null
    $width = 0
    $height = 0
    if ($null -ne $windowFrame) {
        $x = [int][Math]::Round($windowFrame.x)
        $y = [int][Math]::Round($windowFrame.y)
        $width = [int][Math]::Max(0, [Math]::Round($windowFrame.width))
        $height = [int][Math]::Max(0, [Math]::Round($windowFrame.height))
    }
    $app = New-HappyAppRecord $process
    [pscustomobject]@{
        app = $app
        windows = @([pscustomobject]@{
            index = 0
            app = $app
            id = [int64]$handle
            title = [HappyDesktopWin32]::GetWindowTitle($handle)
            x = $x
            y = $y
            width = $width
            height = $height
            isMinimized = $false
            isOffscreen = $false
            screenIndex = $null
            platform = [pscustomobject]@{ backend = "uia"; nativeWindowHandle = [int64]$handle }
        })
    }
}

function Test-HappyPathUnderRoot([string]$Path, [string]$Root) {
    if ([string]::IsNullOrWhiteSpace($Root)) { return $false }
    try {
        $fullPath = [System.IO.Path]::GetFullPath($Path)
        $fullRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
        return $fullPath.StartsWith($fullRoot, [System.StringComparison]::OrdinalIgnoreCase)
    } catch {
        return $false
    }
}

function Test-HappyAllowedInstallLocation([string]$Path) {
    $roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    foreach ($root in $roots) {
        if (Test-HappyPathUnderRoot $Path $root) { return $true }
    }
    return $false
}

function Resolve-HappyRegisteredAppPath([string]$ExecutableName) {
    if ([string]::IsNullOrWhiteSpace($ExecutableName)) { return $null }
    # Why: Start-Process finds apps such as chrome.exe through App Paths, which PATH lookup misses.
    foreach ($hive in @("HKCU:", "HKLM:")) {
        $entry = Get-ItemProperty -LiteralPath "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$ExecutableName" -ErrorAction SilentlyContinue
        if ($null -eq $entry -or [string]::IsNullOrWhiteSpace([string]$entry.'(default)')) { continue }
        $path = [Environment]::ExpandEnvironmentVariables(([string]$entry.'(default)').Trim('"'))
        if (Test-Path -LiteralPath $path -PathType Leaf) { return [System.IO.Path]::GetFullPath($path) }
    }
    return $null
}

function Resolve-HappyLaunchExecutable([string]$Query) {
    $needle = $Query.Trim()
    if ([System.IO.Path]::IsPathRooted($needle)) {
        if (-not (Test-Path -LiteralPath $needle -PathType Leaf)) { throw "appNotFound(`"$Query`")" }
        $full = [System.IO.Path]::GetFullPath($needle)
        if (Test-HappyAllowedInstallLocation $full) { return $full }
        $registered = Resolve-HappyRegisteredAppPath ([System.IO.Path]::GetFileName($full))
        if ($null -ne $registered -and [string]::Equals($registered, $full, [System.StringComparison]::OrdinalIgnoreCase)) { return $full }
        throw "permission_denied: refusing to launch executable outside Program Files or registered App Paths: $Query"
    }
    if ($needle.Contains("/") -or $needle.Contains("\")) {
        throw "permission_denied: refusing to launch a relative path executable: $Query"
    }
    $exe = if ($needle.EndsWith(".exe", [System.StringComparison]::OrdinalIgnoreCase)) { $needle } else { "$needle.exe" }
    $command = Get-Command -Name ([WildcardPattern]::Escape($exe)) -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $command) { return [string]$command.Source }
    $registered = Resolve-HappyRegisteredAppPath $exe
    if ($null -ne $registered) { return $registered }
    throw "appNotFound(`"$Query`")"
}

function Wait-HappyLaunchedWindow([int]$ProcessId, [string]$ProcessName, [DateTime]$StartedAt, [int]$TimeoutMilliseconds) {
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMilliseconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
        if ($null -ne $process -and $process.MainWindowHandle -ne 0) { return $process }
        if ($null -eq $process) {
            # Why: stubs such as Windows 11's notepad.exe start the real app under the same name and exit.
            $handoff = Get-HappyWindowProcesses | Where-Object {
                $_.ProcessName -ieq $ProcessName -and $_.StartTime -ge $StartedAt
            } | Select-Object -First 1
            if ($null -ne $handoff) { return $handoff }
        }
        Start-Sleep -Milliseconds 100
    }
    Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
}

function New-HappyLaunchResult($Process, [bool]$Launched) {
    $owner = [uint32]0
    [void][HappyDesktopWin32]::GetWindowThreadProcessId([HappyDesktopWin32]::GetForegroundWindow(), [ref]$owner)
    # Why: measured, not taken from the request; an app may raise itself however it was started.
    $delivery = if ($owner -eq $Process.Id) { "foreground" } else { "background" }
    [pscustomobject]@{ ok = $true; app = New-HappyAppRecord $Process; launched = $Launched; delivery = $delivery }
}

function Find-HappyRunningLaunchTarget([string]$ProcessName, [string]$ExecutablePath = "") {
    # Why: starting a running app again usually opens a second window over the user's work; tray-only apps count too.
    $session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    $running = @(Get-Process -Name ([WildcardPattern]::Escape($ProcessName)) -ErrorAction SilentlyContinue | Where-Object {
        # A resolved executable must be that file, not another copy with the same name.
        $_.SessionId -eq $session -and ([string]::IsNullOrEmpty($ExecutablePath) -or [string]$_.Path -ieq $ExecutablePath)
    }) | Sort-Object { $_.MainWindowHandle -eq 0 } | Select-Object -First 1
    if ($null -ne $running) { Assert-HappyProcessAllowed $running }
    $running
}

function Invoke-HappyLaunchApp($Operation) {
    $query = ([string]$Operation.app).Trim()
    if ([string]::IsNullOrWhiteSpace($query)) { throw 'appNotFound("")' }
    # A bare name means any running copy; a path means that file, checked once it resolves.
    if (-not [System.IO.Path]::IsPathRooted($query)) {
        $queryName = if ($query.EndsWith(".exe", [System.StringComparison]::OrdinalIgnoreCase)) { $query.Substring(0, $query.Length - 4) } else { $query }
        $running = Find-HappyRunningLaunchTarget $queryName
        if ($null -ne $running) { return New-HappyLaunchResult $running $false }
    }

    $executable = [System.IO.Path]::GetFullPath((Resolve-HappyLaunchExecutable $query))
    # Why: an App Paths alias can name a differently named executable.
    $running = Find-HappyRunningLaunchTarget ([System.IO.Path]::GetFileNameWithoutExtension($executable)) $executable
    if ($null -ne $running) { return New-HappyLaunchResult $running $false }
    $name = [System.IO.Path]::GetFileNameWithoutExtension($executable).ToLowerInvariant().Replace(" ", "")
    foreach ($fragment in $BlockedAppFragments) {
        if ($name.Contains($fragment.Replace(" ", ""))) { throw "appBlocked(`"$name`")" }
    }
    $activate = [bool]$Operation.activate
    # Why: Electron-based apps would start as bare Node if ELECTRON_RUN_AS_NODE leaked from a Node host.
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    $startedAt = (Get-Date).AddSeconds(-1)
    try {
        $processId = if ($activate) {
            (Start-Process -FilePath $executable -PassThru).Id
        } else {
            [HappyDesktopWin32]::LaunchWithoutForeground($executable, [System.IO.Path]::GetDirectoryName($executable))
        }
    } catch {
        throw "app_launch_failed: could not launch '$query': $($_.Exception.Message)"
    }
    $process = Wait-HappyLaunchedWindow $processId ([System.IO.Path]::GetFileNameWithoutExtension($executable)) $startedAt 10000
    if ($null -eq $process) {
        throw "app_launch_failed: the process started for '$query' exited; if it handed off to another process, find that one with list-apps"
    }
    $result = New-HappyLaunchResult $process $true
    # Why: an app that still took the foreground keeps the keyboard; burying it would hide where typing goes.
    if (-not $activate -and $result.delivery -eq "background" -and $process.MainWindowHandle -ne 0) {
        [void][HappyDesktopWin32]::SendWindowToBack([IntPtr]$process.MainWindowHandle)
    }
    $result
}

function Get-HappyHandshake {
    [pscustomobject]@{
        platform = "win32"
        provider = "happy-computer-use-windows"
        providerVersion = "1.0.0"
        protocolVersion = 1
        supports = [pscustomobject]@{
            apps = [pscustomobject]@{ list = $true; bundleIds = $false; pids = $true; launch = $true }
            windows = [pscustomobject]@{ list = $true; targetById = $true; targetByIndex = $true; focus = $false; moveResize = $false }
            observation = [pscustomobject]@{ screenshot = $true; annotatedScreenshot = $false; elementFrames = $true; ocr = $false; disabledState = $true }
            actions = [pscustomobject]@{
                click = $true
                typeText = $true
                typeTextElement = $true
                pressKey = $true
                hotkey = $true
                pasteText = $true
                scroll = $true
                drag = $true
                setValue = $true
                performAction = $true
            }
            surfaces = [pscustomobject]@{ menus = $false; dialogs = $false; dock = $false; menubar = $false }
            # Why: only UI Automation actions reach a background window; real mouse and key input is refused without restoreWindow.
            input = [pscustomobject]@{ background = $false }
        }
    }
}

function Test-HappySameRuntimeId($Left, $Right) {
    if ($null -eq $Left -or $null -eq $Right -or $Left.Count -ne $Right.Count) { return $false }
    for ($i = 0; $i -lt $Left.Count; $i++) {
        if ([int]$Left[$i] -ne [int]$Right[$i]) { return $false }
    }
    $true
}

function Find-HappyElement($RootElement, $Record) {
    if ($null -eq $Record) { return $null }
    if ($Record.index -eq 0) { return $RootElement }

    try {
        $descendants = $RootElement.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
        for ($i = 0; $i -lt $descendants.Count; $i++) {
            $candidate = $descendants.Item($i)
            if (Test-HappySameRuntimeId @($candidate.GetRuntimeId()) @($Record.runtimeId)) {
                return $candidate
            }
        }
    } catch {}
    $null
}

# Why: UI Automation's Invoke and Toggle focus a WinForms button first, which activates its background window;
# BM_CLICK runs the button's own click (and check box or radio state) with no focus change.
function Invoke-HappyNativeButtonClick($Element, $Process) {
    if ($null -eq $Process) { return $false }
    # Why: measured on WinForms, whose buttons click on BM_CLICK directly; a user32 button simulates the mouse and
    # sets focus, which can fail in an inactive dialog, so those keep the UI Automation pattern.
    if ((Get-HappyProperty $Element "ClassName") -notmatch "^WindowsForms\d+\.BUTTON\.") { return $false }
    $button = Get-HappyNativeControl $Element $Process "Button"
    if ($null -eq $button) { return $false }
    # Why: a group box shares the Button class but presses nothing; real buttons offer one of these patterns.
    $patterns = @(try { $Element.GetSupportedPatterns() } catch { @() })
    $pressable = @([Windows.Automation.InvokePattern]::Pattern, [Windows.Automation.TogglePattern]::Pattern, [Windows.Automation.SelectionItemPattern]::Pattern)
    if (@($patterns | Where-Object { $pressable -contains $_ }).Count -eq 0) { return $false }
    # A click that opens a modal dialog doesn't return until the dialog closes, so an unanswered BM_CLICK still counts as sent.
    [void][HappyDesktopWin32]::SendControlMessage($button, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
    $true
}

# False only when the element offers none of these patterns; a pattern that fails is an error, never a cue for a real click.
function Invoke-HappyPrimaryAction($Element, $Index, $Process, $Dialog) {
    if ($null -eq $Dialog -and (Invoke-HappyNativeButtonClick $Element $Process)) { return $true }
    foreach ($pattern in @(
        [Windows.Automation.InvokePattern]::Pattern,
        [Windows.Automation.SelectionItemPattern]::Pattern,
        [Windows.Automation.TogglePattern]::Pattern
    )) {
        $instance = $null
        if (-not $Element.TryGetCurrentPattern($pattern, [ref]$instance)) { continue }
        $name = ([string]$pattern.ProgrammaticName) -replace "PatternIdentifiers\.Pattern$", ""
        try {
            if ($pattern -eq [Windows.Automation.InvokePattern]::Pattern) { $instance.Invoke() }
            elseif ($pattern -eq [Windows.Automation.SelectionItemPattern]::Pattern) { $instance.Select() }
            else { $instance.Toggle() }
            return $true
        } catch {
            # Why: PowerShell wraps exceptions from method calls, so match the provider's own exception.
            $failure = $_.Exception.GetBaseException()
            if ($failure -is [Windows.Automation.ElementNotEnabledException]) {
                throw "element_not_enabled: element $Index is disabled, so no input was sent; do what enables it first, then run get-app-state and retry once its line no longer lists disabled"
            }
            throw "UI Automation $name failed on element ${Index}: $($failure.Message); no mouse click was sent in its place. Run get-app-state to check whether it took effect before retrying"
        }
    }
    $false
}

function Invoke-HappyNamedAction($Element, [string]$Action) {
    $wanted = ""
    # Why: accept the rendered name ("ScrollToVisible") and macOS's spaced form ("scroll to visible").
    if ($null -ne $Action) { $wanted = ($Action -replace "\s+", "").ToLowerInvariant() }
    switch ($wanted) {
        "invoke" {
            $pattern = $null
            if (-not $Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
                return $false
            }
            $pattern.Invoke()
            return $true
        }
        "select" {
            $pattern = $Element.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
            $pattern.Select()
            return $true
        }
        "toggle" {
            $pattern = $Element.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
            $pattern.Toggle()
            return $true
        }
        "expand" {
            $pattern = $Element.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)
            $pattern.Expand()
            return $true
        }
        "collapse" {
            $pattern = $Element.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)
            $pattern.Collapse()
            return $true
        }
        "scrolltovisible" {
            $pattern = $Element.GetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern)
            $pattern.ScrollIntoView()
            return $true
        }
        default {
            return $false
        }
    }
}

function Test-HappyRangeValueMatches([string]$Actual, [double]$Expected) {
    # Why: allow float32 rounding (0.1 reads back 0.100000001), but cap it so a snapped neighbour never verifies at any size.
    $actualNumber = 0.0
    [double]::TryParse($Actual, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$actualNumber) -and
        [Math]::Abs($actualNumber - $Expected) -le [Math]::Min(1e-6 * [Math]::Max(1.0, [Math]::Abs($Expected)), 1e-3)
}

function Set-HappyNativeComboValue($Element, $Process, [string]$Value) {
    $combo = Get-HappyNativeControl $Element $Process "ComboBox"
    if ($null -eq $combo) { return $null }
    # Why: an owner-drawn combo without CBS_HASSTRINGS keeps item data, not names, so its items can't be found by name.
    $style = [HappyDesktopWin32]::GetWindowLong($combo, -16)
    if (($style -band 0x0030) -ne 0 -and ($style -band 0x0200) -eq 0) { return $null }
    $count = [HappyDesktopWin32]::SendControlMessage($combo, 0x0146, [IntPtr]::Zero, [IntPtr]::Zero)
    if ($null -eq $count -or $count -le 0) { return $null }
    # Why: CB_FINDSTRINGEXACT ignores case and wraps, so walk its hits once and keep those whose text matches exactly.
    $exact = @()
    $first = [HappyDesktopWin32]::FindControlString($combo, 0x0158, -1, $Value)
    $hit = $first
    for ($step = 0; $null -ne $hit -and $hit -ge 0 -and $step -lt $count; $step++) {
        $text = [HappyDesktopWin32]::GetControlItemText($combo, 0x0149, 0x0148, [int]$hit)
        if ($text -ceq $Value) { $exact += [int]$hit }
        $hit = [HappyDesktopWin32]::FindControlString($combo, 0x0158, [int]$hit, $Value)
        # Why: a search or read the combo didn't answer could hide a second option with the same name.
        if ($null -eq $text -or $null -eq $hit) {
            throw "window_not_responding: the combo box did not answer its option search in time; nothing was selected"
        }
        if ($hit -eq $first) { break }
    }
    if ($exact.Count -eq 0) { return $null }
    if ($exact.Count -gt 1) { throw "element value is not settable by name: more than one option is named '$Value'" }
    # CB_SETCURSEL changes the selection without opening the list; CBN_SELCHANGE runs the app's own change handler.
    Assert-HappyWindowOwner $combo $Process
    if ($null -eq [HappyDesktopWin32]::SendControlMessage($combo, 0x014E, [IntPtr]$exact[0], [IntPtr]::Zero)) {
        throw "window_not_responding: the combo box did not answer in time; the selection may still change, so run get-app-state before retrying"
    }
    $parent = [HappyDesktopWin32]::GetParent($combo)
    if ($parent -ne [IntPtr]::Zero) {
        Assert-HappyWindowOwner $parent $Process
        $command = [IntPtr]((1 -shl 16) -bor ([HappyDesktopWin32]::GetDlgCtrlID($combo) -band 0xFFFF))
        [void][HappyDesktopWin32]::SendControlMessage($parent, 0x0111, $command, $combo)
    }
    # Why: the change handler ran inside the send above, so the selection now is the one the app kept.
    $selected = [HappyDesktopWin32]::SendControlMessage($combo, 0x0147, [IntPtr]::Zero, [IntPtr]::Zero)
    # Why: a handler that clears the selection leaves CB_ERR (-1), which contradicts the write rather than hiding it.
    $actual = if ($null -eq $selected) { $null } elseif ($selected -lt 0) { "" } else { [HappyDesktopWin32]::GetControlItemText($combo, 0x0149, 0x0148, [int]$selected) }
    $verification = if ($actual -ceq $Value) {
        [pscustomobject]@{ state = "verified"; property = "value" }
    } elseif ($null -eq $actual) {
        [pscustomobject]@{ state = "unverified"; reason = "readback_unsupported" }
    } else {
        [pscustomobject]@{ state = "unverified"; reason = "value_mismatch"; actualPreview = $actual }
    }
    [pscustomobject]@{ verification = $verification }
}

function Set-HappyNativeEditValue($Element, $Process, [int]$Index, [string]$Value) {
    $edit = Get-HappyNativeEdit $Element $Process
    if ($null -eq $edit) { return $null }
    $action = Invoke-HappyEditTextInsertion $edit $Index $Value -ReplaceAll
    $verification = if ($action.verification.state -eq "verified") {
        [pscustomobject]@{ state = "verified"; property = "value" }
    } elseif ($action.verification.reason -eq "text_mismatch") {
        [pscustomobject]@{ state = "unverified"; reason = "value_mismatch" }
    } else {
        $action.verification
    }
    [pscustomobject]@{ verification = $verification }
}

function Set-HappyElementValue($Element, $Process, [int]$Index, [string]$Value) {
    if ($null -ne $Process) {
        # Why: these write native controls without focusing them; a disabled one is locked against the user, so it is refused.
        $native = (Test-HappyEditClass (Get-HappyProperty $Element "ClassName")) -or (Test-HappyNativeClass (Get-HappyProperty $Element "ClassName") "ComboBox")
        if ($native -and (Test-HappyElementDisabled $Element)) {
            throw "element_not_enabled: element $Index is disabled, so no input was sent; do what enables it first, then run get-app-state and retry once its line no longer lists disabled"
        }
        $combo = Set-HappyNativeComboValue $Element $Process $Value
        if ($null -ne $combo) { return $combo }
        $edit = Set-HappyNativeEditValue $Element $Process $Index $Value
        if ($null -ne $edit) { return $edit }
    }
    $pattern = $null
    try {
        $pattern = $Element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
        if (-not $pattern.Current.IsReadOnly) {
            $pattern.SetValue($Value)
            return [pscustomobject]@{ verification = $null }
        }
    } catch {}
    # A combo can hide its editable child in the compact tree. Never retry a refused or failed value write.
    if ($null -ne $Process -and $native -and $null -eq $pattern -and $Element.Current.ControlType -eq [Windows.Automation.ControlType]::ComboBox) {
        $condition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)
        $child = $Element.FindFirst([Windows.Automation.TreeScope]::Children, $condition)
        if ($null -ne $child -and -not (Test-HappyElementDisabled $child)) {
            return Set-HappyNativeEditValue $child $Process $Index $Value
        }
    }
    if (-not (Test-HappyRangeValueWritable $Element)) { return $null }
    $range = $Element.GetCurrentPattern([Windows.Automation.RangeValuePattern]::Pattern)
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $number = 0.0
    if (-not [double]::TryParse($Value, [Globalization.NumberStyles]::Float, $culture, [ref]$number) -or [double]::IsNaN($number)) {
        throw "value must be a number for this range control"
    }
    $minimum = [double]$range.Current.Minimum
    $maximum = [double]$range.Current.Maximum
    if ($number -lt $minimum -or $number -gt $maximum) {
        throw "value $Value is outside this range control's $($minimum.ToString($culture))..$($maximum.ToString($culture))"
    }
    $range.SetValue($number)
    # Why: Chromium applies the write asynchronously, so poll briefly like macOS's settled readback.
    $stopwatch = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $actual = Get-HappyRangeValueText $Element
        $matched = Test-HappyRangeValueMatches $actual $number
        if ($matched -or $stopwatch.ElapsedMilliseconds -ge 500) { break }
        Start-Sleep -Milliseconds 25
    }
    $verification = if ($matched) {
        [pscustomobject]@{ state = "verified"; property = "value"; expected = $Value; actualPreview = $actual }
    } elseif ([string]::IsNullOrEmpty($actual)) {
        # Why: a failed read is not evidence the write failed; only a read-back number can contradict it.
        [pscustomobject]@{ state = "unverified"; reason = "readback_unsupported"; expected = $Value }
    } else {
        [pscustomobject]@{ state = "unverified"; reason = "value_mismatch"; expected = $Value; actualPreview = $actual }
    }
    [pscustomobject]@{ verification = $verification }
}

function Get-HappyScrollPattern($Element, $RootElement, [bool]$Vertical) {
    $rootId = Get-HappyRuntimeId $RootElement
    $current = $Element
    # Why: an item's ScrollPattern lives on its list or viewport, the same container a wheel at its center would scroll.
    while ($null -ne $current) {
        try {
            $pattern = $current.GetCurrentPattern([Windows.Automation.ScrollPattern]::Pattern)
            $scrollable = if ($Vertical) { $pattern.Current.VerticallyScrollable } else { $pattern.Current.HorizontallyScrollable }
            if ($scrollable) { return $pattern }
        } catch {}
        if (Test-HappySameRuntimeId (Get-HappyRuntimeId $current) $rootId) { break }
        $current = try { [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($current) } catch { $null }
    }
    $null
}

function Test-HappyElementWithin($Element, $RootElement) {
    $rootId = Get-HappyRuntimeId $RootElement
    $current = $Element
    for ($depth = 0; $null -ne $current -and $depth -le $MaxDepth; $depth++) {
        if (Test-HappySameRuntimeId (Get-HappyRuntimeId $current) $rootId) { return $true }
        $current = try { [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($current) } catch { $null }
    }
    $false
}

# The element a wheel at this screen point would scroll: what is drawn there, else (when another window covers it)
# the innermost on-screen scroll container under it.
function Find-HappyScrollContainerAt($RootElement, [double]$ScreenX, [double]$ScreenY, [bool]$Vertical) {
    try {
        $hit = [Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point $ScreenX, $ScreenY))
        if (Test-HappyElementWithin $hit $RootElement) { return $hit }
    } catch {}
    $candidates = @($RootElement)
    try {
        $condition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::IsScrollPatternAvailableProperty, $true)
        $found = $RootElement.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
        for ($i = 0; $i -lt $found.Count; $i++) { $candidates += $found.Item($i) }
    } catch {}
    $best = $null
    $bestArea = [double]::PositiveInfinity
    foreach ($candidate in $candidates) {
        try {
            if ($candidate.Current.IsOffscreen) { continue }
            $rect = $candidate.Current.BoundingRectangle
            if ($rect.IsEmpty -or $ScreenX -lt $rect.X -or $ScreenY -lt $rect.Y -or $ScreenX -ge $rect.X + $rect.Width -or $ScreenY -ge $rect.Y + $rect.Height) { continue }
            $pattern = $candidate.GetCurrentPattern([Windows.Automation.ScrollPattern]::Pattern)
            $scrollable = if ($Vertical) { $pattern.Current.VerticallyScrollable } else { $pattern.Current.HorizontallyScrollable }
            $area = $rect.Width * $rect.Height
            # Why: FindAll lists ancestors first, so a tie goes to the nested viewport.
            if ($scrollable -and $area -le $bestArea) { $best = $candidate; $bestArea = $area }
        } catch {}
    }
    $best
}

function Get-HappyScrollPercent($Pattern, [bool]$Vertical) {
    try {
        if ($Vertical) { return [double]$Pattern.Current.VerticalScrollPercent }
        [double]$Pattern.Current.HorizontalScrollPercent
    } catch {
        $null
    }
}

function Get-HappyScrollViewSize($Pattern, [bool]$Vertical) {
    try {
        if ($Vertical) { return [double]$Pattern.Current.VerticalViewSize }
        [double]$Pattern.Current.HorizontalViewSize
    } catch {
        $null
    }
}

function Wait-HappyScrollPercentChange($Pattern, [bool]$Vertical, $Before) {
    # Why: WPF and Chromium move the viewport after the call returns, so poll briefly for the new position.
    $stopwatch = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $after = Get-HappyScrollPercent $Pattern $Vertical
        if ($after -ne $Before -or $stopwatch.ElapsedMilliseconds -ge 500) { return $after }
        Start-Sleep -Milliseconds 25
    }
}

# Moves a fraction of a page by scroll percentage, where one page is the visible share of the content.
function Invoke-HappyScrollPercent($Pattern, [bool]$Vertical, [bool]$Forward, [double]$Pages, [double]$Before) {
    $viewSize = Get-HappyScrollViewSize $Pattern $Vertical
    if ($null -eq $viewSize -or $viewSize -le 0 -or $viewSize -ge 100) { return $false }
    # Why: scroll percent spans the hidden part only, so one view is viewSize / (100 - viewSize) of that range.
    $step = $Pages * 100 * $viewSize / (100 - $viewSize)
    $target = [Math]::Min(100.0, [Math]::Max(0.0, $(if ($Forward) { $Before + $step } else { $Before - $step })))
    if ($target -eq $Before) { return $true }
    $unchanged = [Windows.Automation.ScrollPattern]::NoScroll
    try {
        if ($Vertical) { $Pattern.SetScrollPercent($unchanged, $target) } else { $Pattern.SetScrollPercent($target, $unchanged) }
    } catch {
        return $false
    }
    # Why: the target differs from the start, so an unmoved position means the provider ignored the write.
    $after = Wait-HappyScrollPercentChange $Pattern $Vertical $Before
    $null -ne $after -and $after -ne $Before
}

# Why: ScrollPattern on a list box focuses it first, which activates its background window; LB_SETTOPINDEX pages the
# list itself. A page is the rows the list shows.
function Invoke-HappyNativeListScroll($Element, $RootElement, $Process, [string]$Direction, [double]$Pages) {
    if ($null -eq $Process -or $Direction -notin @("up", "down")) { return $false }
    $rootId = Get-HappyRuntimeId $RootElement
    $current = $Element
    $list = $null
    # Why: an item scrolls with its list box, the window a wheel at its center would scroll.
    while ($null -ne $current -and $null -eq $list) {
        $list = Get-HappyNativeControl $current $Process "ListBox"
        if (Test-HappySameRuntimeId (Get-HappyRuntimeId $current) $rootId) { break }
        $current = try { [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($current) } catch { $null }
    }
    if ($null -eq $list) { return $false }
    # Why: rows of an LBS_OWNERDRAWVARIABLE list differ in height, so a page can't be counted in rows, and an
    # LBS_MULTICOLUMN list pages sideways.
    if (([HappyDesktopWin32]::GetWindowLong($list, -16) -band 0x0220) -ne 0) { return $false }
    $top = [HappyDesktopWin32]::SendControlMessage($list, 0x018E, [IntPtr]::Zero, [IntPtr]::Zero)
    $count = [HappyDesktopWin32]::SendControlMessage($list, 0x018B, [IntPtr]::Zero, [IntPtr]::Zero)
    $itemHeight = [HappyDesktopWin32]::SendControlMessage($list, 0x01A1, [IntPtr]::Zero, [IntPtr]::Zero)
    if ($null -eq $top -or $null -eq $count -or $null -eq $itemHeight -or $itemHeight -le 0 -or $count -le 0) { return $false }
    $rows = [Math]::Max(1, [Math]::Floor([HappyDesktopWin32]::GetClientHeight($list) / $itemHeight))
    $step = [int][Math]::Max(1, [Math]::Round($rows * $Pages))
    $target = if ($Direction -eq "down") { $top + $step } else { $top - $step }
    # Why: a list that shows every row leaves the scroll to an enclosing ScrollPattern.
    if ($count -le $rows) { return $false }
    $target = [Math]::Max(0, [Math]::Min($count - $rows, $target))
    # Why: at that end already there is nothing left to move, as ScrollPattern reports at the end of its content.
    if ($target -eq $top) { return $true }
    if ($null -eq [HappyDesktopWin32]::SendControlMessage($list, 0x0197, [IntPtr][int]$target, [IntPtr]::Zero)) {
        throw "window_not_responding: the list did not answer in time; it may still scroll, so run get-app-state before retrying"
    }
    $true
}

function Invoke-HappyScrollPattern($Element, $RootElement, $Process, [string]$Direction, [double]$Pages) {
    if ($null -eq $Element) { return $false }
    if (Invoke-HappyNativeListScroll $Element $RootElement $Process $Direction $Pages) { return $true }
    $vertical = $Direction -in @("up", "down")
    $forward = $Direction -in @("down", "right")
    $pattern = Get-HappyScrollPattern $Element $RootElement $vertical
    if ($null -eq $pattern) { return $false }
    # Why: without a readable position nothing can tell the end of the content from a refused scroll.
    $before = Get-HappyScrollPercent $pattern $vertical
    if ($null -eq $before -or $before -lt 0) { return $false }
    if ($Pages -ne [Math]::Floor($Pages)) { return Invoke-HappyScrollPercent $pattern $vertical $forward $Pages $before }
    $amount = if ($forward) { [Windows.Automation.ScrollAmount]::LargeIncrement } else { [Windows.Automation.ScrollAmount]::LargeDecrement }
    $none = [Windows.Automation.ScrollAmount]::NoAmount
    for ($page = 0; $page -lt $Pages; $page++) {
        try {
            if ($vertical) { $pattern.Scroll($none, $amount) } else { $pattern.Scroll($amount, $none) }
        } catch {
            # Why: a refusal before any page moved means ScrollPattern can't do it; after that it is the end of the content.
            return $page -gt 0
        }
        $after = Wait-HappyScrollPercentChange $pattern $vertical $before
        if ($null -eq $after -or $after -eq $before) {
            # Why: a first page that doesn't move away from the end means the provider ignored it; later ones reached the end.
            $atEnd = if ($forward) { $before -ge 99.99 } else { $before -le 0.01 }
            if ($page -eq 0 -and -not $atEnd) { return $false }
            break
        }
        $before = $after
    }
    $true
}

function Get-HappyRequiredNumber($Value, [string]$Name) {
    if ($null -eq $Value) { throw "$Name is required" }
    $number = [double]$Value
    if ([double]::IsNaN($number) -or [double]::IsInfinity($number)) {
        throw "$Name must be a finite number"
    }
    $number
}

function Get-HappyPositiveInteger($Value, [string]$Name) {
    if ($null -eq $Value) { $Value = 1 }
    $number = [int]$Value
    if ($number -le 0) { throw "$Name must be a positive integer" }
    $number
}

function Get-HappyPositiveNumber($Value, [string]$Name) {
    if ($null -eq $Value) { $Value = 1 }
    $number = Get-HappyRequiredNumber $Value $Name
    if ($number -le 0) { throw "$Name must be a positive number" }
    $number
}

function Get-HappyRequiredString($Value, [string]$Name) {
    if ($null -eq $Value) { throw "$Name is required" }
    $text = [string]$Value
    if ($text.Length -eq 0) { throw "$Name is required" }
    $text
}

function Assert-HappyElementFound($Element, $Record) {
    if ($null -ne $Record -and $null -eq $Element) { throw "stale element frame; run get-app-state again and use a fresh element index" }
}

# Screen point for real mouse input: the element's center when the request names one, else window-local x/y.
function Get-HappyPointerPoint($Element, $Record, $X, $Y, [string]$XName, [string]$YName, $WindowFrame, [string]$Boundary = "target window") {
    if ($null -eq $WindowFrame) { throw "stale element: cannot read the $Boundary bounds; run get-app-state again" }
    if ($null -ne $Record) {
        $point = Get-HappyElementScreenPoint $Element
        if ($null -eq $point) { throw "stale element frame; run get-app-state again and use a fresh element index" }
        $screenX = [int]$point.x
        $screenY = [int]$point.y
    } else {
        $localX = Get-HappyRequiredNumber $X $XName
        $localY = Get-HappyRequiredNumber $Y $YName
        $screenX = [int][Math]::Round($WindowFrame.x + $localX)
        $screenY = [int][Math]::Round($WindowFrame.y + $localY)
    }
    if (
        $screenX -lt $WindowFrame.x -or
        $screenY -lt $WindowFrame.y -or
        $screenX -ge ($WindowFrame.x + $WindowFrame.width) -or
        $screenY -ge ($WindowFrame.y + $WindowFrame.height)
    ) {
        throw "point is outside the $Boundary"
    }
    @{
        x = $screenX
        y = $screenY
    }
}

function Get-HappyElementScreenPoint($Element) {
    if ($null -eq $Element) { return $null }
    try {
        $rect = $Element.Current.BoundingRectangle
        if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
            return @{
                x = [int][Math]::Round($rect.X + ($rect.Width / 2))
                y = [int][Math]::Round($rect.Y + ($rect.Height / 2))
            }
        }
    } catch {}
    $null
}

function Send-HappyMouseClick([int]$ScreenX, [int]$ScreenY, [string]$Button, [int]$Count, [string]$Modifiers) {
    [void][HappyDesktopWin32]::SetCursorPos($ScreenX, $ScreenY)
    $buttonName = if ([string]::IsNullOrWhiteSpace($Button)) { "left" } else { $Button.ToLowerInvariant() }
    switch ($buttonName) {
        "left" { $down = $MouseEvents.LeftDown; $up = $MouseEvents.LeftUp }
        "right" { $down = $MouseEvents.RightDown; $up = $MouseEvents.RightUp }
        "middle" { $down = $MouseEvents.MiddleDown; $up = $MouseEvents.MiddleUp }
        default { throw "unsupported mouse button: $Button" }
    }

    $modifierKeys = @(Get-HappyClickModifierVirtualKeys $Modifiers)
    $clickCount = Get-HappyPositiveInteger $Count "click_count"
    if ($modifierKeys.Count -eq 0) {
        for ($i = 0; $i -lt $clickCount; $i++) {
            [HappyDesktopWin32]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 35
            [HappyDesktopWin32]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
        }
        return
    }
    for ($i = 0; $i -lt $clickCount; $i++) {
        [HappyDesktopWin32]::SendModifiedClick(
            [byte[]]$modifierKeys,
            [uint32]$down,
            [uint32]$up
        )
        if ($i + 1 -lt $clickCount) { Start-Sleep -Milliseconds 35 }
    }
}

function Send-HappyDrag($From, $To) {
    $startX = [int]$From.x
    $startY = [int]$From.y
    $endX = [int]$To.x
    $endY = [int]$To.y
    [void][HappyDesktopWin32]::SetCursorPos($startX, $startY)
    [HappyDesktopWin32]::mouse_event($MouseEvents.LeftDown, 0, 0, 0, [UIntPtr]::Zero)
    for ($step = 1; $step -le 12; $step++) {
        $x = [int][Math]::Round($startX + (($endX - $startX) * $step / 12))
        $y = [int][Math]::Round($startY + (($endY - $startY) * $step / 12))
        [void][HappyDesktopWin32]::SetCursorPos($x, $y)
        Start-Sleep -Milliseconds 20
    }
    [HappyDesktopWin32]::mouse_event($MouseEvents.LeftUp, 0, 0, 0, [UIntPtr]::Zero)
}

function Send-HappyText([IntPtr]$WindowHandle, [string]$Text) {
    Assert-HappyStillFocused $WindowHandle
    if (-not [HappyDesktopWin32]::SendUnicodeText($Text)) {
        throw "SendInput did not deliver the text; inspect the field before retrying"
    }
}

function Get-HappyVirtualKey([string]$Key) {
    $normalized = $Key.ToLowerInvariant()
    $map = @{
        "return" = 0x0D; "enter" = 0x0D; "tab" = 0x09; "escape" = 0x1B; "esc" = 0x1B
        "backspace" = 0x08; "delete" = 0x2E; "space" = 0x20; "left" = 0x25
        "up" = 0x26; "right" = 0x27; "down" = 0x28; "home" = 0x24; "end" = 0x23
    }
    if ($map.ContainsKey($normalized)) { return $map[$normalized] }
    if ($normalized.Length -eq 1) { return [int][char]$normalized.ToUpperInvariant()[0] }
    throw "Unsupported key: $Key"
}

function Assert-HappyStillFocused([IntPtr]$WindowHandle) {
    # Why: keys go to whatever is in front, so a user switching windows since the focus check must not receive them.
    if (-not (Test-HappyWindowFocused $WindowHandle)) {
        throw "window_not_focused: the target window lost focus before the keys were sent; nothing was sent"
    }
}

function Send-HappyKey([IntPtr]$WindowHandle, [string]$Key) {
    Assert-HappyStillFocused $WindowHandle
    [System.Windows.Forms.SendKeys]::SendWait((ConvertTo-HappySendKeysKey $Key))
}

$script:HappyAsciiWhitespace = " `t`r`n".ToCharArray()

# Why: Ordinal maps prevent PowerShell's culture-sensitive switch/-in from ignoring format controls like U+200B.
$script:HappyModifierVirtualKeys = [System.Collections.Hashtable]::new([System.StringComparer]::Ordinal)
foreach ($name in @("ctrl", "control", "cmdorctrl", "commandorcontrol")) { $script:HappyModifierVirtualKeys[$name] = 0x11 }
$script:HappyModifierVirtualKeys["shift"] = 0x10
foreach ($name in @("alt", "option")) { $script:HappyModifierVirtualKeys[$name] = 0x12 }
foreach ($name in @("meta", "super", "win", "cmd", "command")) { $script:HappyModifierVirtualKeys[$name] = 0x5B }

$script:HappySendKeysModifierPrefixes = [System.Collections.Hashtable]::new([System.StringComparer]::Ordinal)
foreach ($name in @("ctrl", "control", "cmdorctrl", "commandorcontrol")) { $script:HappySendKeysModifierPrefixes[$name] = "^" }
$script:HappySendKeysModifierPrefixes["shift"] = "+"
foreach ($name in @("alt", "option")) { $script:HappySendKeysModifierPrefixes[$name] = "%" }

$script:HappyUnsupportedSendKeysModifiers = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
foreach ($name in @("meta", "super", "win", "cmd", "command")) { [void]$script:HappyUnsupportedSendKeysModifiers.Add($name) }

$script:HappySendKeysNamedKeys = [System.Collections.Hashtable]::new([System.StringComparer]::Ordinal)
$script:HappySendKeysNamedKeys["return"] = "{ENTER}"
$script:HappySendKeysNamedKeys["enter"] = "{ENTER}"
$script:HappySendKeysNamedKeys["tab"] = "{TAB}"
$script:HappySendKeysNamedKeys["escape"] = "{ESC}"
$script:HappySendKeysNamedKeys["esc"] = "{ESC}"
$script:HappySendKeysNamedKeys["backspace"] = "{BACKSPACE}"
$script:HappySendKeysNamedKeys["delete"] = "{DELETE}"
$script:HappySendKeysNamedKeys["space"] = " "
$script:HappySendKeysNamedKeys["left"] = "{LEFT}"
$script:HappySendKeysNamedKeys["up"] = "{UP}"
$script:HappySendKeysNamedKeys["right"] = "{RIGHT}"
$script:HappySendKeysNamedKeys["down"] = "{DOWN}"
$script:HappySendKeysNamedKeys["home"] = "{HOME}"
$script:HappySendKeysNamedKeys["end"] = "{END}"
$script:HappySendKeysNamedKeys["pageup"] = "{PGUP}"
$script:HappySendKeysNamedKeys["page_up"] = "{PGUP}"
$script:HappySendKeysNamedKeys["pagedown"] = "{PGDN}"
$script:HappySendKeysNamedKeys["page_down"] = "{PGDN}"
$script:HappySendKeysNamedKeys["insert"] = "{INSERT}"

function Get-HappyModifierVirtualKey([string]$Modifier) {
    $normalized = $Modifier.ToLowerInvariant()
    if ($script:HappyModifierVirtualKeys.ContainsKey($normalized)) {
        return $script:HappyModifierVirtualKeys[$normalized]
    }
    throw "Unsupported modifier: $Modifier"
}

function Get-HappyClickModifierVirtualKeys([string]$Modifiers) {
    if ([string]::IsNullOrEmpty($Modifiers.Trim($script:HappyAsciiWhitespace))) { return @() }
    $parts = @($Modifiers.Split("+") | ForEach-Object { $_.Trim($script:HappyAsciiWhitespace) })
    $emptyParts = @($parts | Where-Object { [string]::IsNullOrEmpty($_) })
    if ($parts.Count -eq 0 -or $emptyParts.Count -gt 0) {
        throw "Click modifiers require modifier keys only"
    }
    @($parts | ForEach-Object { Get-HappyModifierVirtualKey $_ })
}

function Split-HappyKeySpec([string]$KeySpec) {
    $trimmed = $KeySpec.Trim($script:HappyAsciiWhitespace)
    if ([string]::IsNullOrEmpty($trimmed)) { throw "Unsupported key: $KeySpec" }
    if ([string]::Equals($trimmed, "+", [System.StringComparison]::Ordinal)) { return ,@("+") }
    $rawParts = @($trimmed.Split("+") | ForEach-Object { $_.Trim($script:HappyAsciiWhitespace) })
    if ($rawParts.Count -ge 3 -and [string]::IsNullOrEmpty($rawParts[$rawParts.Count - 1]) -and [string]::IsNullOrEmpty($rawParts[$rawParts.Count - 2])) {
        $parts = @($rawParts[0..($rawParts.Count - 3)]) + @("+")
    } else {
        $parts = $rawParts
    }
    if (@($parts | Where-Object { [string]::IsNullOrEmpty($_) }).Count -gt 0) {
        throw "Unsupported key: $KeySpec"
    }
    return ,$parts
}

function Get-HappySendKeysModifierPrefix([string]$Token) {
    $normalized = $Token.ToLowerInvariant()
    if ($script:HappySendKeysModifierPrefixes.ContainsKey($normalized)) {
        return $script:HappySendKeysModifierPrefixes[$normalized]
    }
    if ($script:HappyUnsupportedSendKeysModifiers.Contains($normalized)) {
        throw "Unsupported modifier: $Token"
    }
    return $null
}

function ConvertTo-HappySendKeysHotkey([string]$KeySpec) {
    $parts = Split-HappyKeySpec $KeySpec
    $key = $null
    $prefixes = [System.Collections.Generic.List[string]]::new()
    foreach ($part in $parts) {
        $modifierPrefix = Get-HappySendKeysModifierPrefix $part
        if ($null -ne $modifierPrefix) {
            if (-not $prefixes.Contains($modifierPrefix)) {
                [void]$prefixes.Add($modifierPrefix)
            }
        } else {
            if ($null -ne $key) { throw "Unsupported key: $KeySpec" }
            $key = $part
        }
    }
    if ($null -eq $key) { throw "Unsupported key: $KeySpec" }
    # SendKeys adds Shift for an uppercase letter, turning Ctrl+A into Ctrl+Shift+A.
    if ($prefixes.Count -gt 0 -and $key.Length -eq 1) { $key = $key.ToLowerInvariant() }
    ($prefixes -join "") + (ConvertTo-HappySendKeysKey $key)
}

function Send-HappyHotkey([IntPtr]$WindowHandle, [string]$KeySpec) {
    $keys = ConvertTo-HappySendKeysHotkey $KeySpec
    Assert-HappyStillFocused $WindowHandle
    [System.Windows.Forms.SendKeys]::SendWait($keys)
}

function ConvertTo-HappySendKeysText([string]$Text) {
    $builder = New-Object System.Text.StringBuilder
    foreach ($character in $Text.ToCharArray()) {
        $value = [string]$character
        if ($value -eq "`r") { continue }
        if ($value -eq "`n") { [void]$builder.Append("{ENTER}"); continue }
        if ("+^%~(){}[]".Contains($value)) {
            [void]$builder.Append("{").Append($value).Append("}")
        } else {
            [void]$builder.Append($value)
        }
    }
    $builder.ToString()
}

function ConvertTo-HappySendKeysKey([string]$Key) {
    $trimmed = $Key.Trim($script:HappyAsciiWhitespace)
    if ([string]::IsNullOrEmpty($trimmed)) { throw "Unsupported key: $Key" }
    $normalized = $trimmed.ToLowerInvariant()
    if ($script:HappySendKeysNamedKeys.ContainsKey($normalized)) {
        return $script:HappySendKeysNamedKeys[$normalized]
    }
    if ($trimmed.Length -eq 1) { return (ConvertTo-HappySendKeysText $trimmed) }
    throw "Unsupported key: $Key"
}

function Send-HappyPasteText([IntPtr]$WindowHandle, [string]$Text) {
    $previous = $null
    $hadPrevious = $false
    try { $previous = [System.Windows.Forms.Clipboard]::GetDataObject() } catch {}
    $hadPrevious = $null -ne $previous
    try {
        Set-Clipboard -Value $Text
        Send-HappyHotkey $WindowHandle "Ctrl+v"
    } finally {
        if ($hadPrevious) {
            try { [System.Windows.Forms.Clipboard]::SetDataObject($previous, $true) } catch {}
        } else {
            try { [System.Windows.Forms.Clipboard]::Clear() } catch {}
        }
    }
}

$script:HappyHeldDisplayKeys = @{}

$script:HappyDomCodeToVk = @{
    # Letters
    "KeyA" = @{ vk = 0x41; ext = $false }; "KeyB" = @{ vk = 0x42; ext = $false }; "KeyC" = @{ vk = 0x43; ext = $false }
    "KeyD" = @{ vk = 0x44; ext = $false }; "KeyE" = @{ vk = 0x45; ext = $false }; "KeyF" = @{ vk = 0x46; ext = $false }
    "KeyG" = @{ vk = 0x47; ext = $false }; "KeyH" = @{ vk = 0x48; ext = $false }; "KeyI" = @{ vk = 0x49; ext = $false }
    "KeyJ" = @{ vk = 0x4A; ext = $false }; "KeyK" = @{ vk = 0x4B; ext = $false }; "KeyL" = @{ vk = 0x4C; ext = $false }
    "KeyM" = @{ vk = 0x4D; ext = $false }; "KeyN" = @{ vk = 0x4E; ext = $false }; "KeyO" = @{ vk = 0x4F; ext = $false }
    "KeyP" = @{ vk = 0x50; ext = $false }; "KeyQ" = @{ vk = 0x51; ext = $false }; "KeyR" = @{ vk = 0x52; ext = $false }
    "KeyS" = @{ vk = 0x53; ext = $false }; "KeyT" = @{ vk = 0x54; ext = $false }; "KeyU" = @{ vk = 0x55; ext = $false }
    "KeyV" = @{ vk = 0x56; ext = $false }; "KeyW" = @{ vk = 0x57; ext = $false }; "KeyX" = @{ vk = 0x58; ext = $false }
    "KeyY" = @{ vk = 0x59; ext = $false }; "KeyZ" = @{ vk = 0x5A; ext = $false }
    # Digits
    "Digit0" = @{ vk = 0x30; ext = $false }; "Digit1" = @{ vk = 0x31; ext = $false }; "Digit2" = @{ vk = 0x32; ext = $false }
    "Digit3" = @{ vk = 0x33; ext = $false }; "Digit4" = @{ vk = 0x34; ext = $false }; "Digit5" = @{ vk = 0x35; ext = $false }
    "Digit6" = @{ vk = 0x36; ext = $false }; "Digit7" = @{ vk = 0x37; ext = $false }; "Digit8" = @{ vk = 0x38; ext = $false }
    "Digit9" = @{ vk = 0x39; ext = $false }
    # Punctuation
    "Semicolon" = @{ vk = 0xBA; ext = $false }; "Equal" = @{ vk = 0xBB; ext = $false }; "Comma" = @{ vk = 0xBC; ext = $false }
    "Minus" = @{ vk = 0xBD; ext = $false }; "Period" = @{ vk = 0xBE; ext = $false }; "Slash" = @{ vk = 0xBF; ext = $false }
    "Backquote" = @{ vk = 0xC0; ext = $false }; "BracketLeft" = @{ vk = 0xDB; ext = $false }; "Backslash" = @{ vk = 0xDC; ext = $false }
    "BracketRight" = @{ vk = 0xDD; ext = $false }; "Quote" = @{ vk = 0xDE; ext = $false }; "IntlBackslash" = @{ vk = 0xE2; ext = $false }
    # Control & editing
    "Backspace" = @{ vk = 0x08; ext = $false }; "Tab" = @{ vk = 0x09; ext = $false }; "Enter" = @{ vk = 0x0D; ext = $false }
    "Pause" = @{ vk = 0x13; ext = $false }; "CapsLock" = @{ vk = 0x14; ext = $false }; "Escape" = @{ vk = 0x1B; ext = $false }
    "Space" = @{ vk = 0x20; ext = $false }; "PrintScreen" = @{ vk = 0x2C; ext = $true }; "ScrollLock" = @{ vk = 0x91; ext = $false }
    "ContextMenu" = @{ vk = 0x5D; ext = $true }
    # Navigation (extended)
    "PageUp" = @{ vk = 0x21; ext = $true }; "PageDown" = @{ vk = 0x22; ext = $true }; "End" = @{ vk = 0x23; ext = $true }
    "Home" = @{ vk = 0x24; ext = $true }; "ArrowLeft" = @{ vk = 0x25; ext = $true }; "ArrowUp" = @{ vk = 0x26; ext = $true }
    "ArrowRight" = @{ vk = 0x27; ext = $true }; "ArrowDown" = @{ vk = 0x28; ext = $true }; "Insert" = @{ vk = 0x2D; ext = $true }
    "Delete" = @{ vk = 0x2E; ext = $true }
    # Function keys
    "F1" = @{ vk = 0x70; ext = $false }; "F2" = @{ vk = 0x71; ext = $false }; "F3" = @{ vk = 0x72; ext = $false }; "F4" = @{ vk = 0x73; ext = $false }
    "F5" = @{ vk = 0x74; ext = $false }; "F6" = @{ vk = 0x75; ext = $false }; "F7" = @{ vk = 0x76; ext = $false }; "F8" = @{ vk = 0x77; ext = $false }
    "F9" = @{ vk = 0x78; ext = $false }; "F10" = @{ vk = 0x79; ext = $false }; "F11" = @{ vk = 0x7A; ext = $false }; "F12" = @{ vk = 0x7B; ext = $false }
    "F13" = @{ vk = 0x7C; ext = $false }; "F14" = @{ vk = 0x7D; ext = $false }; "F15" = @{ vk = 0x7E; ext = $false }; "F16" = @{ vk = 0x7F; ext = $false }
    "F17" = @{ vk = 0x80; ext = $false }; "F18" = @{ vk = 0x81; ext = $false }; "F19" = @{ vk = 0x82; ext = $false }; "F20" = @{ vk = 0x83; ext = $false }
    "F21" = @{ vk = 0x84; ext = $false }; "F22" = @{ vk = 0x85; ext = $false }; "F23" = @{ vk = 0x86; ext = $false }; "F24" = @{ vk = 0x87; ext = $false }
    # Numpad
    "NumLock" = @{ vk = 0x90; ext = $true }; "Numpad0" = @{ vk = 0x60; ext = $false }; "Numpad1" = @{ vk = 0x61; ext = $false }
    "Numpad2" = @{ vk = 0x62; ext = $false }; "Numpad3" = @{ vk = 0x63; ext = $false }; "Numpad4" = @{ vk = 0x64; ext = $false }
    "Numpad5" = @{ vk = 0x65; ext = $false }; "Numpad6" = @{ vk = 0x66; ext = $false }; "Numpad7" = @{ vk = 0x67; ext = $false }
    "Numpad8" = @{ vk = 0x68; ext = $false }; "Numpad9" = @{ vk = 0x69; ext = $false }; "NumpadMultiply" = @{ vk = 0x6A; ext = $false }
    "NumpadAdd" = @{ vk = 0x6B; ext = $false }; "NumpadSubtract" = @{ vk = 0x6D; ext = $false }; "NumpadDecimal" = @{ vk = 0x6E; ext = $false }
    "NumpadDivide" = @{ vk = 0x6F; ext = $true }; "NumpadEnter" = @{ vk = 0x0D; ext = $true }
    # Modifiers
    "ShiftLeft" = @{ vk = 0xA0; ext = $false }; "ShiftRight" = @{ vk = 0xA1; ext = $true }
    "ControlLeft" = @{ vk = 0xA2; ext = $false }; "ControlRight" = @{ vk = 0xA3; ext = $true }
    "AltLeft" = @{ vk = 0xA4; ext = $false }; "AltRight" = @{ vk = 0xA5; ext = $true }
    "MetaLeft" = @{ vk = 0x5B; ext = $true }; "MetaRight" = @{ vk = 0x5C; ext = $true }
}

function Resolve-HappyDisplayKey([string]$Code, [string]$Key) {
    if (-not [string]::IsNullOrWhiteSpace($Code) -and $script:HappyDomCodeToVk.ContainsKey($Code)) {
        return $script:HappyDomCodeToVk[$Code]
    }
    if ([string]::IsNullOrWhiteSpace($Key)) { return $null }
    if ($script:HappyDomCodeToVk.ContainsKey($Key)) {
        return $script:HappyDomCodeToVk[$Key]
    }
    $lower = $Key.Trim().ToLowerInvariant()
    switch ($lower) {
        "ctrl" { return @{ vk = 0xA2; ext = $false } }
        "control" { return @{ vk = 0xA2; ext = $false } }
        "cmdorctrl" { return @{ vk = 0xA2; ext = $false } }
        "shift" { return @{ vk = 0xA0; ext = $false } }
        "alt" { return @{ vk = 0xA4; ext = $false } }
        "option" { return @{ vk = 0xA4; ext = $false } }
        "meta" { return @{ vk = 0x5B; ext = $true } }
        "win" { return @{ vk = 0x5B; ext = $true } }
        "super" { return @{ vk = 0x5B; ext = $true } }
        "cmd" { return @{ vk = 0x5B; ext = $true } }
        "command" { return @{ vk = 0x5B; ext = $true } }
        "enter" { return @{ vk = 0x0D; ext = $false } }
        "return" { return @{ vk = 0x0D; ext = $false } }
        "esc" { return @{ vk = 0x1B; ext = $false } }
        "escape" { return @{ vk = 0x1B; ext = $false } }
        "tab" { return @{ vk = 0x09; ext = $false } }
        "space" { return @{ vk = 0x20; ext = $false } }
        "backspace" { return @{ vk = 0x08; ext = $false } }
        "del" { return @{ vk = 0x2E; ext = $true } }
        "delete" { return @{ vk = 0x2E; ext = $true } }
        "ins" { return @{ vk = 0x2D; ext = $true } }
        "insert" { return @{ vk = 0x2D; ext = $true } }
        "home" { return @{ vk = 0x24; ext = $true } }
        "end" { return @{ vk = 0x23; ext = $true } }
        "pageup" { return @{ vk = 0x21; ext = $true } }
        "pagedown" { return @{ vk = 0x22; ext = $true } }
        "up" { return @{ vk = 0x26; ext = $true } }
        "arrowup" { return @{ vk = 0x26; ext = $true } }
        "down" { return @{ vk = 0x28; ext = $true } }
        "arrowdown" { return @{ vk = 0x28; ext = $true } }
        "left" { return @{ vk = 0x25; ext = $true } }
        "arrowleft" { return @{ vk = 0x25; ext = $true } }
        "right" { return @{ vk = 0x27; ext = $true } }
        "arrowright" { return @{ vk = 0x27; ext = $true } }
        default {
            if ($lower.Length -eq 1) {
                $ch = $lower.ToUpperInvariant()[0]
                if ($ch -ge 'A' -and $ch -le 'Z') { return @{ vk = [int]$ch; ext = $false } }
                if ($ch -ge '0' -and $ch -le '9') { return @{ vk = [int]$ch; ext = $false } }
            }
            if ($lower -match '^f([1-9]|1[0-9]|2[0-4])$') {
                return @{ vk = (0x6F + [int]$Matches[1]); ext = $false }
            }
            return $null
        }
    }
}

function Release-HappyDisplayKeys {
    $keys = @($script:HappyHeldDisplayKeys.Keys)
    $script:HappyHeldDisplayKeys.Clear()
    foreach ($vk in $keys) {
        $ext = $false
        if ($vk -in @(0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2C, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0x6F, 0x90, 0xA1, 0xA3, 0xA5)) {
            $ext = $true
        }
        [void][HappyDesktopWin32]::SendKeyCode([uint16]$vk, $true, $ext)
    }
}

function Invoke-HappyDisplayInput($Operation) {
    $event = $Operation.event
    if ($null -eq $event) {
        throw "displayInput requires an event object"
    }
    $display = Resolve-HappyDisplayBounds $Operation
    $bounds = $display.bounds
    if ($bounds.Width -le 0 -or $bounds.Height -le 0) {
        throw "display '$($display.id)' has invalid bounds"
    }
    $toDisplayPoint = {
        param($nx, $ny)
        $cx = [Math]::Max(0.0, [Math]::Min(1.0, [double]$nx))
        $cy = [Math]::Max(0.0, [Math]::Min(1.0, [double]$ny))
        $px = [int][Math]::Round($bounds.X + $cx * [Math]::Max(1, $bounds.Width - 1))
        $py = [int][Math]::Round($bounds.Y + $cy * [Math]::Max(1, $bounds.Height - 1))
        [pscustomobject]@{ x = $px; y = $py }
    }
    $joinModifiers = {
        param($raw)
        if ($null -eq $raw) { return "" }
        if ($raw -is [System.Collections.IEnumerable] -and -not ($raw -is [string])) {
            return (@($raw | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) -join "+")
        }
        return [string]$raw
    }

    $kind = if ($null -ne $event.kind) { ([string]$event.kind).ToLowerInvariant() } else { "" }
    switch ($kind) {
        "mouse" {
            $evType = if ($null -ne $event.event) { ([string]$event.event).ToLowerInvariant() } elseif ($null -ne $event.type) { ([string]$event.type).ToLowerInvariant() } else { "click" }
            $mods = & $joinModifiers $event.modifiers
            if ($evType -eq "drag") {
                $fx = if ($null -ne $event.fromX) { $event.fromX } else { 0.5 }
                $fy = if ($null -ne $event.fromY) { $event.fromY } else { 0.5 }
                $tx = if ($null -ne $event.toX) { $event.toX } else { 0.5 }
                $ty = if ($null -ne $event.toY) { $event.toY } else { 0.5 }
                $from = & $toDisplayPoint $fx $fy
                $to = & $toDisplayPoint $tx $ty
                Send-HappyDrag $from $to
                return [pscustomobject]@{ ok = $true }
            }
            if ($evType -eq "scroll") {
                $nx = if ($null -ne $event.x) { $event.x } else { 0.5 }
                $ny = if ($null -ne $event.y) { $event.y } else { 0.5 }
                $pt = & $toDisplayPoint $nx $ny
                [void][HappyDesktopWin32]::SetCursorPos($pt.x, $pt.y)
                $dir = if ($null -ne $event.direction -and -not [string]::IsNullOrWhiteSpace([string]$event.direction)) { ([string]$event.direction).ToLowerInvariant() } else { "" }
                $dx = if ($null -ne $event.deltaX) { [double]$event.deltaX } else { 0.0 }
                $dy = if ($null -ne $event.deltaY) { [double]$event.deltaY } else { 0.0 }
                if ([string]::IsNullOrEmpty($dir)) {
                    if ([Math]::Abs($dy) -ge [Math]::Abs($dx)) { $dir = if ($dy -ge 0) { "down" } else { "up" } }
                    else { $dir = if ($dx -ge 0) { "right" } else { "left" } }
                }
                $pages = if ($null -ne $event.pages) { [Math]::Max(1, [int][Math]::Ceiling([double]$event.pages)) } else {
                    $mag = [Math]::Max([Math]::Abs($dy), [Math]::Abs($dx))
                    if ($mag -gt 0) { [Math]::Max(1, [Math]::Min(10, [int][Math]::Round($mag / 120.0))) } else { 1 }
                }
                $wheelFlag = if ($dir -eq "left" -or $dir -eq "right") { 0x1000 } else { 0x0800 }
                $delta = if ($dir -eq "up" -or $dir -eq "right") { 120 * $pages } else { -120 * $pages }
                [HappyDesktopWin32]::mouse_event([uint32]$wheelFlag, 0, 0, [int]$delta, [UIntPtr]::Zero)
                return [pscustomobject]@{ ok = $true }
            }
            $nx = if ($null -ne $event.x) { $event.x } else { 0.5 }
            $ny = if ($null -ne $event.y) { $event.y } else { 0.5 }
            $pt = & $toDisplayPoint $nx $ny
            if ($evType -eq "move") {
                [void][HappyDesktopWin32]::SetCursorPos($pt.x, $pt.y)
            } elseif ($evType -eq "down") {
                [void][HappyDesktopWin32]::SetCursorPos($pt.x, $pt.y)
                [HappyDesktopWin32]::mouse_event($MouseEvents.LeftDown, 0, 0, 0, [UIntPtr]::Zero)
            } elseif ($evType -eq "up") {
                [void][HappyDesktopWin32]::SetCursorPos($pt.x, $pt.y)
                [HappyDesktopWin32]::mouse_event($MouseEvents.LeftUp, 0, 0, 0, [UIntPtr]::Zero)
            } elseif ($evType -eq "right-click") {
                Send-HappyMouseClick $pt.x $pt.y "right" 1 $mods
            } elseif ($evType -eq "middle-click") {
                Send-HappyMouseClick $pt.x $pt.y "middle" 1 $mods
            } elseif ($evType -eq "double-click" -or $evType -eq "doubleclick") {
                Send-HappyMouseClick $pt.x $pt.y "left" 2 $mods
            } else {
                $button = if ($null -ne $event.button -and -not [string]::IsNullOrWhiteSpace([string]$event.button)) { ([string]$event.button).ToLowerInvariant() } else { "left" }
                $count = if ($null -ne $event.count) { [int]$event.count } else { 1 }
                Send-HappyMouseClick $pt.x $pt.y $button $count $mods
            }
            return [pscustomobject]@{ ok = $true }
        }
        "key" {
            $evAction = if ($null -ne $event.action) { ([string]$event.action).ToLowerInvariant() } elseif ($null -ne $event.type) { ([string]$event.type).ToLowerInvariant() } else { "press" }
            $key = if ($null -ne $event.key) { [string]$event.key } else { "" }
            $code = if ($null -ne $event.code) { [string]$event.code } else { "" }
            $mapped = Resolve-HappyDisplayKey $code $key
            if ($null -ne $mapped) {
                $vk = [uint16]$mapped.vk
                $ext = [bool]$mapped.ext
                if ($evAction -eq "down") {
                    [void][HappyDesktopWin32]::SendKeyCode($vk, $false, $ext)
                    $script:HappyHeldDisplayKeys[$vk] = $ext
                    return [pscustomobject]@{ ok = $true }
                }
                if ($evAction -eq "up") {
                    [void][HappyDesktopWin32]::SendKeyCode($vk, $true, $ext)
                    $script:HappyHeldDisplayKeys.Remove($vk)
                    return [pscustomobject]@{ ok = $true }
                }
                if ($evAction -eq "press") {
                    $modVks = @()
                    if ($null -ne $event.modifiers) {
                        foreach ($m in $event.modifiers) {
                            $mm = Resolve-HappyDisplayKey "" ([string]$m)
                            if ($null -ne $mm) { $modVks += $mm }
                        }
                    }
                    foreach ($mm in $modVks) { [void][HappyDesktopWin32]::SendKeyCode([uint16]$mm.vk, $false, [bool]$mm.ext) }
                    [void][HappyDesktopWin32]::SendKeyCode($vk, $false, $ext)
                    [void][HappyDesktopWin32]::SendKeyCode($vk, $true, $ext)
                    for ($i = $modVks.Count - 1; $i -ge 0; $i--) {
                        [void][HappyDesktopWin32]::SendKeyCode([uint16]$modVks[$i].vk, $true, [bool]$modVks[$i].ext)
                    }
                    return [pscustomobject]@{ ok = $true }
                }
            }
            if ($evAction -eq "press" -and -not [string]::IsNullOrWhiteSpace($key)) {
                $mods = & $joinModifiers $event.modifiers
                if (-not [string]::IsNullOrWhiteSpace($mods)) {
                    $fg = [HappyDesktopWin32]::GetForegroundWindow()
                    if ($fg -ne [IntPtr]::Zero) { Send-HappyHotkey $fg "$mods+$key" }
                } else {
                    [System.Windows.Forms.SendKeys]::SendWait((ConvertTo-HappySendKeysKey $key))
                }
            }
            return [pscustomobject]@{ ok = $true }
        }
        "release-keys" {
            Release-HappyDisplayKeys
            return [pscustomobject]@{ ok = $true }
        }
        "hotkey" {
            $rawKeys = @()
            if ($event.keys -is [System.Collections.IEnumerable] -and -not ($event.keys -is [string])) {
                foreach ($k in $event.keys) {
                    $s = [string]$k
                    if (-not [string]::IsNullOrWhiteSpace($s)) { $rawKeys += $s.Trim() }
                }
            }
            $mappedList = @()
            $allMapped = ($rawKeys.Count -gt 0)
            foreach ($k in $rawKeys) {
                $mm = Resolve-HappyDisplayKey $k $k
                if ($null -eq $mm) { $allMapped = $false; break }
                $mappedList += $mm
            }
            if ($allMapped) {
                foreach ($mm in $mappedList) { [void][HappyDesktopWin32]::SendKeyCode([uint16]$mm.vk, $false, [bool]$mm.ext) }
                Start-Sleep -Milliseconds 15
                for ($i = $mappedList.Count - 1; $i -ge 0; $i--) {
                    [void][HappyDesktopWin32]::SendKeyCode([uint16]$mappedList[$i].vk, $true, [bool]$mappedList[$i].ext)
                }
                return [pscustomobject]@{ ok = $true }
            }
            $combo = & $joinModifiers $event.keys
            if (-not [string]::IsNullOrWhiteSpace($combo)) {
                $fg = [HappyDesktopWin32]::GetForegroundWindow()
                if ($fg -ne [IntPtr]::Zero) { Send-HappyHotkey $fg $combo }
            }
            return [pscustomobject]@{ ok = $true }
        }
        "text" {
            $text = if ($null -ne $event.text) { [string]$event.text } else { "" }
            if ($text.Length -gt 0) {
                [void][HappyDesktopWin32]::SendUnicodeText($text)
            }
            return [pscustomobject]@{ ok = $true }
        }
        "paste" {
            $text = if ($null -ne $event.text) { [string]$event.text } else { "" }
            if ($text.Length -gt 0) {
                $fg = [HappyDesktopWin32]::GetForegroundWindow()
                if ($fg -ne [IntPtr]::Zero) { Send-HappyPaste $fg $text }
            }
            return [pscustomobject]@{ ok = $true }
        }
        default {
            throw "unsupported displayInput event kind: $kind"
        }
    }
}

function Invoke-HappyOperation($Operation) {
    if ($Operation.tool -ne "handshake" -and $Operation.tool -ne "list_apps") {
        [HappyDesktopWin32]::WakeDisplayIfNeeded(10000)
    }
    $screenshotRequest = if ([bool]$Operation.noScreenshot) { $null } else { Get-HappyScreenshotRequest $Operation }
    if ($Operation.tool -eq "displayInput" -or $Operation.tool -eq "display_input") {
        return Invoke-HappyDisplayInput $Operation
    }
    if ($Operation.tool -eq "captureDisplay" -or $Operation.tool -eq "capture_display") {
        $request = Get-HappyScreenshotRequest $Operation
        $screenshot = Get-HappyDisplayCapture $Operation $request
        $response = [ordered]@{ ok = $true; screenshot = $screenshot }
        foreach ($key in @("dataBase64", "format", "mimeType", "width", "height", "scale", "displayId")) {
            if ($null -ne $screenshot.$key) { $response[$key] = $screenshot.$key }
        }
        return [pscustomobject]$response
    }
    if ($Operation.tool -eq "handshake") {
        return [pscustomobject]@{ ok = $true; capabilities = Get-HappyHandshake }
    }
    if ($Operation.tool -eq "list_apps") {
        return [pscustomobject]@{ ok = $true; apps = @(Get-HappyAppList) }
    }
    if ($Operation.tool -eq "list_windows") {
        $list = Get-HappyWindowList $Operation.app
        return [pscustomobject]@{ ok = $true; app = $list.app; windows = @($list.windows) }
    }
    if ($Operation.tool -eq "launch_app") {
        return Invoke-HappyLaunchApp $Operation
    }
    if ($Operation.tool -eq "get_app_state") {
        return [pscustomobject]@{ ok = $true; snapshot = New-HappySnapshot $Operation.app $screenshotRequest $Operation.windowId $Operation.windowIndex ([bool]$Operation.restoreWindow) $Operation.root }
    }

    $process = Find-HappyProcess $Operation.app
    Assert-HappyInputAllowed $process
    $handle = Resolve-HappyTargetWindow $process $Operation.windowId $Operation.windowIndex
    $process | Add-Member -NotePropertyName TargetWindow -NotePropertyValue $handle
    $root = Get-HappyRootElement $process $handle
    $restoreWindow = [bool]$Operation.restoreWindow
    $windowFrame = if ($null -ne $Operation.windowBounds) { $Operation.windowBounds } else { Get-HappyWindowFrame $handle $root }
    $element = Find-HappyElement $root $Operation.element
    $dialog = if ($null -ne $element) { Get-HappyElementDialog $element $process }
    $fromElement = Find-HappyElement $root $Operation.fromElement
    $toElement = Find-HappyElement $root $Operation.toElement
    $typesIntoElement = $Operation.tool -eq "type_text" -and $null -ne $Operation.element
    $keyWindow = $handle
    if ($Operation.tool -in @("type_text", "press_key", "hotkey", "paste_text") -and -not $typesIntoElement) {
        $keyWindow = Resolve-HappyKeyboardWindow $process $handle $root $Operation
    }
    $foregroundBefore = [HappyDesktopWin32]::GetForegroundWindow()
    # Why: a stale or frameless target must fail before any refusal or raise; a minimized window has no frames until restored.
    $validatePointsBeforeRaise = -not [HappyDesktopWin32]::IsIconic($handle)
    $action = $null
    $toggleBefore = ""

    switch ($Operation.tool) {
        "click" {
            Assert-HappyElementFound $element $Operation.element
            $clickCount = Get-HappyPositiveInteger $Operation.click_count "click_count"
            $button = if ([string]::IsNullOrWhiteSpace([string]$Operation.mouse_button)) { "left" } else { ([string]$Operation.mouse_button).ToLowerInvariant() }
            if ($button -notin @("left", "right", "middle")) { throw "unsupported mouse button: $($Operation.mouse_button)" }
            [void](Get-HappyClickModifierVirtualKeys $Operation.modifiers)
            if ($null -ne $element -and (Test-HappyElementDisabled $element)) {
                throw "element_not_enabled: element $($Operation.element.index) is disabled, so no input was sent; do what enables it first, then run get-app-state and retry once its line no longer lists disabled"
            }
            $pointerNeed = if (-not [string]::IsNullOrWhiteSpace([string]$Operation.modifiers)) { "a click with modifiers needs the real mouse and keyboard" }
                elseif ($button -eq "right") { "a right-click needs the real mouse" }
                elseif ($button -eq "middle") { "a middle-click needs the real mouse" }
                elseif ($clickCount -gt 1) { "a double or multi-click needs the real mouse" }
                elseif ($null -eq $Operation.element) { "a click by coordinates needs the real mouse" }
                else { $null }
            $alternative = if ($null -eq $Operation.element) { "Click an element by --element-index instead when it lists Invoke, Select or Toggle." } else { "" }
            if ($null -eq $pointerNeed) {
                $toggleBefore = Get-HappyToggleState $element
                if (Invoke-HappyPrimaryAction $element $Operation.element.index $process $dialog) {
                    $action = [pscustomobject]@{ path = "accessibility"; actionName = "primaryAction"; fallbackReason = $null }
                    break
                }
                $pointerNeed = "element $($Operation.element.index) has no Invoke, Select or Toggle action, so clicking it needs the real mouse"
                $alternative = "For a text field, use set-value instead."
            }
            $clickHandle = $handle
            $clickRoot = $root
            $boundary = "target window"
            if ($null -ne $dialog) {
                $clickHandle = $dialog
                $clickRoot = Get-HappyRootElement $process $dialog
                $windowFrame = Get-HappyWindowFrame $dialog $clickRoot
                $validatePointsBeforeRaise = -not [HappyDesktopWin32]::IsIconic($dialog)
                $boundary = "target window (owned dialog)"
            }
            if ($validatePointsBeforeRaise) { [void](Get-HappyPointerPoint $element $Operation.element $Operation.x $Operation.y "x" "y" $windowFrame $boundary) }
            if (-not $restoreWindow) {
                throw (New-HappyForegroundRefusal $process $pointerNeed $alternative)
            }
            $windowFrame = Restore-HappyPointerWindow $process $clickHandle $clickRoot
            $point = Get-HappyPointerPoint $element $Operation.element $Operation.x $Operation.y "x" "y" $windowFrame $boundary
            if ($null -ne $dialog) {
                if ($dialog -ne (Get-HappyElementDialog $element $process)) {
                    throw "stale element: the owned dialog changed; run get-app-state again and use a fresh element index"
                }
                if (-not (Test-HappyWindowFocused $dialog)) {
                    throw "window_not_focused: the owned dialog lost focus; no pointer input was sent"
                }
            }
            $cursor = Get-HappyCursorPosition
            try {
                Send-HappyMouseClick $point.x $point.y $button $clickCount $Operation.modifiers
            } finally {
                Restore-HappyCursorPosition $cursor
            }
            $action = [pscustomobject]@{ path = "synthetic"; actionName = $null; fallbackReason = "actionUnsupported" }
        }
        "perform_secondary_action" {
            if ($null -eq $element) { throw "unknown element_index" }
            # Why: only these two change a toggle, so other actions skip the readback wait.
            if ((([string]$Operation.action) -replace "\s+", "").ToLowerInvariant() -in @("toggle", "invoke")) {
                $toggleBefore = Get-HappyToggleState $element
            }
            if (-not (Invoke-HappyNamedAction $element $Operation.action)) {
                throw "$($Operation.action) is not a valid secondary action"
            }
            $action = [pscustomobject]@{ path = "accessibility"; actionName = $Operation.action; fallbackReason = $null }
        }
        "scroll" {
            $pages = Get-HappyPositiveNumber $Operation.pages "pages"
            $delta = 120 * [int][Math]::Ceiling($pages)
            $mouseEvent = $MouseEvents.Wheel
            if ($Operation.direction -eq "down") {
                $delta = -1 * $delta
            } elseif ($Operation.direction -eq "left") {
                $mouseEvent = $MouseEvents.HorizontalWheel
                $delta = -1 * $delta
            } elseif ($Operation.direction -eq "right") {
                $mouseEvent = $MouseEvents.HorizontalWheel
            } elseif ($Operation.direction -ne "up") {
                throw "unsupported scroll direction: $($Operation.direction)"
            }
            Assert-HappyElementFound $element $Operation.element
            $scrollTarget = $element
            if ($null -eq $Operation.element) {
                $at = Get-HappyPointerPoint $null $null $Operation.x $Operation.y "x" "y" $windowFrame
                $scrollTarget = Find-HappyScrollContainerAt $root $at.x $at.y ($Operation.direction -in @("up", "down"))
            }
            if (Invoke-HappyScrollPattern $scrollTarget $root $process $Operation.direction $pages) {
                $action = [pscustomobject]@{ path = "accessibility"; actionName = "scroll"; fallbackReason = $null }
                break
            }
            if ($validatePointsBeforeRaise) { [void](Get-HappyPointerPoint $element $Operation.element $Operation.x $Operation.y "x" "y" $windowFrame) }
            if (-not $restoreWindow) {
                $where = if ($null -ne $Operation.element) { "element $($Operation.element.index)" } else { "that point" }
                throw (New-HappyForegroundRefusal $process "nothing under $where scrolls $($Operation.direction) through UI Automation, so this scroll needs the real mouse wheel")
            }
            # Why: the wheel scrolls whatever is under the pointer, so the window must be on top.
            $windowFrame = Restore-HappyPointerWindow $process $handle $root
            $point = Get-HappyPointerPoint $element $Operation.element $Operation.x $Operation.y "x" "y" $windowFrame
            $cursor = Get-HappyCursorPosition
            try {
                [void][HappyDesktopWin32]::SetCursorPos([int]$point.x, [int]$point.y)
                [HappyDesktopWin32]::mouse_event($mouseEvent, 0, 0, $delta, [UIntPtr]::Zero)
            } finally {
                Restore-HappyCursorPosition $cursor
            }
            $fallbackReason = if ($null -ne $Operation.element) { "actionUnsupported" } else { $null }
            $action = [pscustomobject]@{ path = "synthetic"; actionName = "scroll"; fallbackReason = $fallbackReason }
        }
        "drag" {
            Assert-HappyElementFound $fromElement $Operation.fromElement
            Assert-HappyElementFound $toElement $Operation.toElement
            if ($validatePointsBeforeRaise) {
                [void](Get-HappyPointerPoint $fromElement $Operation.fromElement $Operation.from_x $Operation.from_y "from_x" "from_y" $windowFrame)
                [void](Get-HappyPointerPoint $toElement $Operation.toElement $Operation.to_x $Operation.to_y "to_x" "to_y" $windowFrame)
            }
            if (-not $restoreWindow) {
                throw (New-HappyForegroundRefusal $process "a drag needs the real mouse, because UI Automation has no drag")
            }
            $windowFrame = Restore-HappyPointerWindow $process $handle $root
            $from = Get-HappyPointerPoint $fromElement $Operation.fromElement $Operation.from_x $Operation.from_y "from_x" "from_y" $windowFrame
            $to = Get-HappyPointerPoint $toElement $Operation.toElement $Operation.to_x $Operation.to_y "to_x" "to_y" $windowFrame
            $cursor = Get-HappyCursorPosition
            try {
                Send-HappyDrag $from $to
            } finally {
                Restore-HappyCursorPosition $cursor
            }
            $action = [pscustomobject]@{ path = "synthetic"; actionName = "drag"; fallbackReason = $null }
        }
        "type_text" {
            $text = Get-HappyRequiredString $Operation.text "text"
            if ($typesIntoElement) {
                $action = Invoke-HappyElementTextInsertion $element $Operation.element $process $handle $root $Operation $text
            } else {
                Send-HappyText $keyWindow $text
                $action = [pscustomobject]@{ path = "synthetic"; actionName = "typeText"; fallbackReason = $null; verification = [pscustomobject]@{ state = "unverified"; reason = "synthetic_input" } }
            }
        }
        "press_key" {
            Send-HappyKey $keyWindow (Get-HappyRequiredString $Operation.key "key")
            $action = [pscustomobject]@{ path = "synthetic"; actionName = "pressKey"; fallbackReason = $null; verification = [pscustomobject]@{ state = "unverified"; reason = "synthetic_input" } }
        }
        "hotkey" {
            Send-HappyHotkey $keyWindow (Get-HappyRequiredString $Operation.key "key")
            $action = [pscustomobject]@{ path = "synthetic"; actionName = "hotkey"; fallbackReason = $null; verification = [pscustomobject]@{ state = "unverified"; reason = "synthetic_input" } }
        }
        "paste_text" {
            Send-HappyPasteText $keyWindow (Get-HappyRequiredString $Operation.text "text")
            $action = [pscustomobject]@{ path = "clipboard"; actionName = "paste"; fallbackReason = $null; verification = [pscustomobject]@{ state = "unverified"; reason = "clipboard_paste" } }
        }
        "set_value" {
            $written = if ($null -ne $element) { Set-HappyElementValue $element $process ([int]$Operation.element.index) ([string]$Operation.value) } else { $null }
            if ($null -eq $written) {
                throw "element value is not settable"
            }
            $action = [pscustomobject]@{ path = "accessibility"; actionName = "setValue"; fallbackReason = $null }
            if ($null -ne $written.verification) {
                $action | Add-Member -NotePropertyName verification -NotePropertyValue $written.verification
            }
        }
        default {
            throw "unsupported tool: $($Operation.tool)"
        }
    }
    # Why: an app can activate itself and hand the foreground back during the observe, so sample before it too.
    $patternTookForeground = $action.path -eq "accessibility" -and (Test-HappyTargetTookForeground $foregroundBefore $process)
    # After the foreground sample, which must not wait on the readback.
    if ($action.path -eq "accessibility") { Add-HappyToggleVerification $action $element $toggleBefore }

    try {
        try {
            # Why: the observe reads the process and window the input went to, even if the action retitled it.
            $snapshot = New-HappySnapshot "pid:$($process.Id)" $screenshotRequest ([int64]$handle) $null
        } catch {
            if ($_.Exception.Message -like "window_not_responding:*") { throw }
            # Why: only a target window the action closed may hand the observe to the app's main window.
            if ([HappyDesktopWin32]::IsTargetWindow($handle, [int]$process.Id)) { throw }
            if ($null -eq $action.verification) {
                $action | Add-Member -NotePropertyName verification -NotePropertyValue ([pscustomobject]@{ state = "unverified"; reason = "window_changed" })
            }
            $snapshot = New-HappySnapshot "pid:$($process.Id)" $screenshotRequest $null $null
        }
    } catch {
        # Why: the input was already sent, so the pre-action "nothing was sent" wording would invite a duplicate retry.
        if ($_.Exception.Message -like "window_not_responding:*") {
            throw "window_not_responding: $(Get-HappyAppName $process) stopped responding after the action was sent; the action may already have been delivered"
        }
        throw
    }
    # Why: real mouse and key input needs the target in front. WPF and others activate their own window for UIA patterns,
    # sometimes after the call returns, so those are measured again once the observe above has given them time.
    $delivery = if ($action.path -eq "accessibility" -and -not $patternTookForeground -and -not (Test-HappyTargetTookForeground $foregroundBefore $process)) { "background" } else { "foreground" }
    $action | Add-Member -NotePropertyName delivery -NotePropertyValue $delivery
    [pscustomobject]@{ ok = $true; action = $action; snapshot = $snapshot }
}

function Invoke-HappyServeLoop {
    # Announce readiness after Add-Type and before reading: absence proves no request ran and permits safe replay.
    # A missing response cannot prove that; replay could duplicate input.
    [Console]::Out.WriteLine('{"ready":true}')
    [Console]::Out.Flush()
    # NDJSON request/response lines may exceed 1 MiB with screenshots; console line IO is memory-bounded.
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $requestId = $null
        try {
            $operation = $line | ConvertFrom-Json
            $requestId = $operation.requestId
            $response = Invoke-HappyOperation $operation
        } catch {
            $response = [pscustomobject]@{ ok = $false; error = [string]$_.Exception.Message }
            # ConvertFrom-Json can fail before reading id; recover it from raw input so the error reaches its request
            # instead of tripping desync cleanup/cooldown and hiding the parse failure.
            if ($null -eq $requestId -and $line -match '"requestId"\s*:\s*(\d+)') {
                $requestId = [long]$Matches[1]
            }
        }
        # Echo id to bind the response; unmatched replies indicate stream desynchronization.
        if ($null -ne $requestId) {
            $response | Add-Member -NotePropertyName requestId -NotePropertyValue $requestId -Force
        }
        [Console]::Out.WriteLine((ConvertTo-Json $response -Depth 100 -Compress))
        [Console]::Out.Flush()
    }
}

if ($Serve) {
    Invoke-HappyServeLoop
} elseif ([string]::IsNullOrWhiteSpace($OperationPath)) {
    Write-HappyJson ([pscustomobject]@{ ok = $false; error = "runtime.ps1 requires an operation path or -Serve" })
} else {
    try {
        $operation = Read-HappyOperation $OperationPath
        Write-HappyJson (Invoke-HappyOperation $operation)
    } catch {
        Write-HappyJson ([pscustomobject]@{ ok = $false; error = [string]$_.Exception.Message })
    }
}
