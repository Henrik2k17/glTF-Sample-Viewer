using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;

namespace MsfsViewer;

static class Program
{
    const string Name = "MSFS Viewer";

    [STAThread]
    static void Main()
    {
        ApplicationConfiguration.Initialize();
        IAsyncDisposable server;
        try
        {
            server = ViewerServer.Start();
        }
        catch (IOException)
        {
            if (!ShowRunningViewer())
            {
                ShowError($"Another program uses the address {ViewerServer.Address}, which the viewer needs.");
            }
            return;
        }
        // The browser needs the message loop, which Run starts
        SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
        OpenViewer();
        Application.Run();
        Task.Run(async () => await server.DisposeAsync()).Wait(TimeSpan.FromSeconds(2));
    }

    static async void OpenViewer()
    {
        try
        {
            var data = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Name, "WebView2");
            var environment = await CoreWebView2Environment.CreateAsync(null, data);
            SharedFolders.Load(environment.UserDataFolder);
            var page = await new ViewerWindow(environment).OpenAsync();
            page.Navigate(ViewerServer.Address.AbsoluteUri);
        }
        catch (Exception error)
        {
            ShowError(error is WebView2RuntimeNotFoundException
                ? "The Microsoft Edge WebView2 Runtime is missing. Install it from " +
                  "https://developer.microsoft.com/microsoft-edge/webview2/ and start the viewer again."
                : $"The viewer could not be opened: {error.Message}");
            Application.Exit();
        }
    }

    /// <summary>The address is taken while the viewer is open: shows its window instead.</summary>
    static bool ShowRunningViewer()
    {
        using var current = Process.GetCurrentProcess();
        var window = Process.GetProcessesByName(current.ProcessName)
            .Where(process => process.Id != current.Id)
            .Select(process => process.MainWindowHandle)
            .FirstOrDefault(handle => handle != IntPtr.Zero);
        if (window == IntPtr.Zero)
        {
            return false;
        }
        if (IsIconic(window))
        {
            ShowWindow(window, Restore);
        }
        SetForegroundWindow(window);
        return true;
    }

    static void ShowError(string message) =>
        MessageBox.Show(message, Name, MessageBoxButtons.OK, MessageBoxIcon.Error);

    const int Restore = 9;

    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr window);

    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr window, int command);

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr window);
}
