using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Management;
using System.Net;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace IutPppoeGuardian
{
    internal static class Program
    {
        private const string MutexName = @"Local\IutPppoeGuardianLauncherMutex";
        private const string DashboardUrl = "http://localhost:3456/";
        private const string HealthUrl = "http://127.0.0.1:3456/api/auth/status";
        private const string SyncUrl = "http://127.0.0.1:3456/api/actions/sync";
        private const string RunRegistryKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunRegistryValueName = "IUT_PPPoE_Guardian";

        private const string DevProjectDir = @"C:\Users\intis\.gemini\antigravity\scratch\iut-pppoe-guardian";
        private const string PreferredNodePath = @"C:\Program Files\nodejs\node.exe";
        // Portable mode: if dist\server.mjs sits next to the EXE, run from there (roommate handoff package)
        private static readonly string ProjectDir = ResolveProjectDir();

        private static string ResolveProjectDir()
        {
            try
            {
                string exeDir = Path.GetDirectoryName(Application.ExecutablePath);
                if (!string.IsNullOrEmpty(exeDir) &&
                    File.Exists(Path.Combine(exeDir, "dist", "server.mjs")))
                {
                    return exeDir;
                }
            }
            catch { }
            return DevProjectDir;
        }

        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool silentBackground = false;
            foreach (string a in args)
            {
                if (string.Equals(a, "--background", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase))
                {
                    silentBackground = true;
                }
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    // Another tray launcher instance is already running: ensure daemon is up & open dashboard
                    if (!IsServerHealthy(1200))
                    {
                        StartDaemonProcess();
                        WaitForServerReady(8000);
                    }
                    if (!silentBackground)
                    {
                        OpenBrowser(DashboardUrl);
                    }
                    return;
                }

                Application.Run(new GuardianTrayContext(silentBackground));
            }
        }

        internal static bool IsServerHealthy(int timeoutMs)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(HealthUrl);
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode >= 200 && (int)resp.StatusCode < 500;
                }
            }
            catch
            {
                return false;
            }
        }

        internal static bool WaitForServerReady(int maxWaitMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < maxWaitMs)
            {
                if (IsServerHealthy(1000))
                {
                    return true;
                }
                Thread.Sleep(250);
            }
            return IsServerHealthy(1000);
        }

        internal static string ResolveNodeExe()
        {
            string bundled = Path.Combine(ProjectDir, "runtime", "node.exe");
            if (File.Exists(bundled))
            {
                return bundled;
            }
            if (File.Exists(PreferredNodePath))
            {
                return PreferredNodePath;
            }
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(';'))
            {
                try
                {
                    if (string.IsNullOrWhiteSpace(dir)) continue;
                    string candidate = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            return "node.exe";
        }

        internal static void EnsureBuiltIfNeeded()
        {
            string serverBundle = Path.Combine(ProjectDir, "dist", "server.mjs");
            string indexHtml = Path.Combine(ProjectDir, "dist", "public", "index.html");
            if (File.Exists(serverBundle) && File.Exists(indexHtml))
            {
                return;
            }

            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = "cmd.exe",
                Arguments = "/c npm.cmd run build",
                WorkingDirectory = ProjectDir,
                CreateNoWindow = true,
                UseShellExecute = false
            };
            using (Process p = Process.Start(psi))
            {
                if (p != null)
                {
                    p.WaitForExit(60000);
                }
            }
        }

        internal static Process StartDaemonProcess()
        {
            if (!Directory.Exists(ProjectDir))
            {
                MessageBox.Show(
                    "Could not find IUT PPPoE Guardian project folder at:\n" + ProjectDir,
                    "IUT PPPoE Guardian",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return null;
            }

            EnsureBuiltIfNeeded();

            string dataDir = Path.Combine(ProjectDir, "data");
            Directory.CreateDirectory(dataDir);
            string logPath = Path.Combine(dataDir, "daemon.log");

            string nodeExe = ResolveNodeExe();
            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"dist/server.mjs\"",
                WorkingDirectory = ProjectDir,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };

            Process proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            object logLock = new object();

            DataReceivedEventHandler writeLine = (sender, e) =>
            {
                if (string.IsNullOrEmpty(e.Data)) return;
                lock (logLock)
                {
                    try
                    {
                        File.AppendAllText(
                            logPath,
                            string.Format("[{0:yyyy-MM-dd HH:mm:ss}] {1}{2}", DateTime.Now, e.Data, Environment.NewLine)
                        );
                    }
                    catch { }
                }
            };

            proc.OutputDataReceived += writeLine;
            proc.ErrorDataReceived += writeLine;

            proc.Start();
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            return proc;
        }

        internal static void StopAllGuardianNodeProcesses(Process trackedChild)
        {
            try
            {
                if (trackedChild != null && !trackedChild.HasExited)
                {
                    trackedChild.Kill();
                    trackedChild.WaitForExit(2000);
                }
            }
            catch { }

            try
            {
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'node.exe'"))
                {
                    foreach (ManagementObject obj in searcher.Get())
                    {
                        string cmd = Convert.ToString(obj["CommandLine"] ?? "");
                        if (cmd.IndexOf("server.mjs", StringComparison.OrdinalIgnoreCase) >= 0 &&
                            (cmd.IndexOf("iut-pppoe-guardian", StringComparison.OrdinalIgnoreCase) >= 0 ||
                             cmd.IndexOf("dist/server.mjs", StringComparison.OrdinalIgnoreCase) >= 0 ||
                             cmd.IndexOf("dist\\server.mjs", StringComparison.OrdinalIgnoreCase) >= 0))
                        {
                            int pid = Convert.ToInt32(obj["ProcessId"]);
                            try
                            {
                                Process p = Process.GetProcessById(pid);
                                p.Kill();
                                p.WaitForExit(1500);
                            }
                            catch { }
                        }
                    }
                }
            }
            catch { }
        }

        internal static void OpenBrowser(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = url,
                    UseShellExecute = true
                });
            }
            catch { }
        }

        internal static void TriggerSyncAsync()
        {
            ThreadPool.QueueUserWorkItem(_ =>
            {
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(SyncUrl);
                    req.Method = "POST";
                    req.ContentLength = 0;
                    req.Timeout = 15000;
                    req.Proxy = null;
                    using (req.GetResponse()) { }
                }
                catch { }
            });
        }

        internal static bool IsStartupEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryKey, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(RunRegistryValueName);
                    return val != null && !string.IsNullOrWhiteSpace(val.ToString());
                }
            }
            catch
            {
                return false;
            }
        }

        internal static void SetStartupEnabled(bool enable)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryKey, true))
                {
                    if (key == null) return;
                    if (enable)
                    {
                        string exePath = Application.ExecutablePath;
                        key.SetValue(RunRegistryValueName, "\"" + exePath + "\" --background");
                    }
                    else
                    {
                        key.DeleteValue(RunRegistryValueName, false);
                    }
                }
            }
            catch { }
        }

        private sealed class GuardianTrayContext : ApplicationContext
        {
            private readonly NotifyIcon _trayIcon;
            private readonly System.Windows.Forms.Timer _watchdogTimer;
            private readonly ToolStripMenuItem _statusItem;
            private readonly ToolStripMenuItem _startupItem;
            private Process _daemonProcess;
            private bool _shuttingDown;

            public GuardianTrayContext(bool silentBackground)
            {
                Icon embeddedIcon = LoadEmbeddedIcon();

                _statusItem = new ToolStripMenuItem("Status: Starting Guardian Daemon...")
                {
                    Enabled = false
                };

                ToolStripMenuItem openItem = new ToolStripMenuItem("Open Guardian Dashboard", null, (s, e) =>
                {
                    EnsureRunningAndOpen();
                });
                openItem.Font = new Font(openItem.Font, FontStyle.Bold);

                ToolStripMenuItem syncItem = new ToolStripMenuItem("Force Usage Sync Now", null, (s, e) =>
                {
                    TriggerSyncAsync();
                    _trayIcon.ShowBalloonTip(
                        2000,
                        "IUT PPPoE Guardian",
                        "Triggered immediate router & IUSERS portal sync.",
                        ToolTipIcon.Info
                    );
                });

                _startupItem = new ToolStripMenuItem("Start Automatically with Windows", null, (s, e) =>
                {
                    bool next = !IsStartupEnabled();
                    SetStartupEnabled(next);
                    UpdateStartupCheck();
                });
                UpdateStartupCheck();

                ToolStripMenuItem logItem = new ToolStripMenuItem("View Daemon Log", null, (s, e) =>
                {
                    string logFile = Path.Combine(ProjectDir, "data", "daemon.log");
                    if (!File.Exists(logFile))
                    {
                        Directory.CreateDirectory(Path.GetDirectoryName(logFile));
                        File.WriteAllText(logFile, "IUT PPPoE Guardian Daemon Log\r\n");
                    }
                    Process.Start(new ProcessStartInfo { FileName = "notepad.exe", Arguments = "\"" + logFile + "\"" });
                });

                ToolStripMenuItem restartItem = new ToolStripMenuItem("Restart Guardian Daemon", null, (s, e) =>
                {
                    RestartDaemon();
                });

                ToolStripMenuItem exitItem = new ToolStripMenuItem("Stop Daemon && Exit", null, (s, e) =>
                {
                    ShutdownAll();
                });

                ContextMenuStrip menu = new ContextMenuStrip();
                menu.Items.Add(_statusItem);
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add(openItem);
                menu.Items.Add(syncItem);
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add(_startupItem);
                menu.Items.Add(logItem);
                menu.Items.Add(restartItem);
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add(exitItem);

                _trayIcon = new NotifyIcon
                {
                    Icon = embeddedIcon,
                    Text = "IUT PPPoE Guardian — Monitoring 200h Quota",
                    ContextMenuStrip = menu,
                    Visible = true
                };
                _trayIcon.DoubleClick += (s, e) => EnsureRunningAndOpen();

                // Launch daemon if not already online
                bool alreadyHealthy = IsServerHealthy(900);
                if (!alreadyHealthy)
                {
                    _daemonProcess = StartDaemonProcess();
                    alreadyHealthy = WaitForServerReady(12000);
                }

                UpdateStatusLabel(alreadyHealthy);

                if (!silentBackground)
                {
                    if (alreadyHealthy)
                    {
                        OpenBrowser(DashboardUrl);
                        _trayIcon.ShowBalloonTip(
                            3000,
                            "IUT PPPoE Guardian Active",
                            "Monitoring your 200h campus Wi-Fi quota in the background (Right-click tray icon for controls).",
                            ToolTipIcon.Info
                        );
                    }
                    else
                    {
                        MessageBox.Show(
                            "Guardian daemon started, but http://localhost:3456 did not respond in time. Check View Daemon Log from the system tray icon.",
                            "IUT PPPoE Guardian",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Warning
                        );
                    }
                }

                // Auto-heal watchdog every 10 seconds
                _watchdogTimer = new System.Windows.Forms.Timer { Interval = 10000 };
                _watchdogTimer.Tick += (s, e) =>
                {
                    if (_shuttingDown) return;
                    ThreadPool.QueueUserWorkItem(_ =>
                    {
                        bool ok = IsServerHealthy(1500);
                        if (!ok && !_shuttingDown)
                        {
                            try
                            {
                                _daemonProcess = StartDaemonProcess();
                                ok = WaitForServerReady(8000);
                            }
                            catch { }
                        }
                        try
                        {
                            if (!menu.IsDisposed && menu.IsHandleCreated)
                            {
                                menu.BeginInvoke((MethodInvoker)(() => UpdateStatusLabel(ok)));
                            }
                            else
                            {
                                UpdateStatusLabel(ok);
                            }
                        }
                        catch { }
                    });
                };
                _watchdogTimer.Start();
            }

            private void UpdateStartupCheck()
            {
                _startupItem.Checked = IsStartupEnabled();
            }

            private void UpdateStatusLabel(bool healthy)
            {
                _statusItem.Text = healthy
                    ? "● Daemon Running (localhost:3456)"
                    : "○ Daemon Reconnecting...";
            }

            private void EnsureRunningAndOpen()
            {
                if (!IsServerHealthy(900))
                {
                    _daemonProcess = StartDaemonProcess();
                    WaitForServerReady(10000);
                }
                UpdateStatusLabel(true);
                OpenBrowser(DashboardUrl);
            }

            private void RestartDaemon()
            {
                _statusItem.Text = "Restarting daemon...";
                StopAllGuardianNodeProcesses(_daemonProcess);
                Thread.Sleep(500);
                _daemonProcess = StartDaemonProcess();
                bool ok = WaitForServerReady(10000);
                UpdateStatusLabel(ok);
                _trayIcon.ShowBalloonTip(
                    2500,
                    "IUT PPPoE Guardian",
                    ok ? "Guardian daemon restarted cleanly." : "Daemon restart encountered an issue.",
                    ok ? ToolTipIcon.Info : ToolTipIcon.Warning
                );
            }

            private void ShutdownAll()
            {
                _shuttingDown = true;
                _watchdogTimer.Stop();
                _trayIcon.Visible = false;
                StopAllGuardianNodeProcesses(_daemonProcess);
                _trayIcon.Dispose();
                Application.Exit();
            }

            private static Icon LoadEmbeddedIcon()
            {
                try
                {
                    Assembly asm = Assembly.GetExecutingAssembly();
                    using (Stream s = asm.GetManifestResourceStream("Guardian.ico"))
                    {
                        if (s != null)
                        {
                            return new Icon(s);
                        }
                    }
                }
                catch { }
                return SystemIcons.Shield;
            }
        }
    }
}
