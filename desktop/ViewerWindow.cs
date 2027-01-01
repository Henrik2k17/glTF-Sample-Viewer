using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace MsfsViewer;

/// <summary>A window with a page of the viewer: the viewer itself, or what it opens in a new tab.</summary>
sealed class ViewerWindow : Form
{
    const string EmptyPage = "about:blank";

    readonly CoreWebView2Environment environment;
    readonly WebView2 webView = new() { Dock = DockStyle.Fill };
    bool pageClosed;
    bool closing;

    public ViewerWindow(CoreWebView2Environment environment)
    {
        this.environment = environment;
        Text = "MSFS Viewer";
        Icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath!);
        ClientSize = new Size(1280, 800);
        WindowState = FormWindowState.Maximized;
        Controls.Add(webView);
    }

    /// <summary>Shows the window and creates its browser, without a page yet.</summary>
    public async Task<CoreWebView2> OpenAsync()
    {
        Show();
        await webView.EnsureCoreWebView2Async(environment);
        var page = webView.CoreWebView2;
        page.Settings.IsStatusBarEnabled = false;
        page.DocumentTitleChanged += (_, _) => Text = page.DocumentTitle;
        page.PermissionRequested += AllowFolders;
        page.NavigationStarting += KeepOtherSitesOut;
        page.NewWindowRequested += OpenNewWindow;
        page.WebMessageReceived += AnswerViewer;
        page.SourceChanged += (_, _) =>
        {
            if (page.Source == EmptyPage)
            {
                BeginInvoke(ClosePage); // not inside the browser's own event
            }
        };
        page.WindowCloseRequested += (_, _) => ClosePage();
        // A crashed page can't be asked anything when closing
        page.ProcessFailed += (_, e) => pageClosed |= e.ProcessFailedKind
            is CoreWebView2ProcessFailedKind.BrowserProcessExited or CoreWebView2ProcessFailedKind.RenderProcessExited;
        return page;
    }

    /// <summary>The viewer only gets folders that were chosen in a dialog or dropped, so it isn't asked about again.</summary>
    static void AllowFolders(object? sender, CoreWebView2PermissionRequestedEventArgs e)
    {
        if (e.PermissionKind == CoreWebView2PermissionKind.FileReadWrite && ViewerServer.Owns(e.Uri))
        {
            e.State = CoreWebView2PermissionState.Allow;
        }
    }

    /// <summary>The messages of src/logic/desktop_app.js.</summary>
    void AnswerViewer(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (ViewerServer.Owns(e.Source) && e.WebMessageAsJson == "\"chooseFolder\"")
        {
            BeginInvoke(ChooseFolder); // a dialog must not open inside the browser's own event
        }
    }

    void ChooseFolder()
    {
        using var dialog = new FolderBrowserDialog
        {
            Description = "Open an MSFS package, a project or a folder with several packages",
            UseDescriptionForTitle = true
        };
        object? chosen = null;
        if (dialog.ShowDialog(this) == DialogResult.OK)
        {
            chosen = new { url = SharedFolders.Share(dialog.SelectedPath), path = dialog.SelectedPath };
        }
        webView.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(chosen));
    }

    void KeepOtherSitesOut(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (ViewerServer.Owns(e.Uri))
        {
            pageClosed = false; // e.g. loaded again after a crash
        }
        else if (e.Uri != EmptyPage)
        {
            e.Cancel = true;
            OpenInBrowser(e.Uri);
        }
    }

    async void OpenNewWindow(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        if (!ViewerServer.Owns(e.Uri))
        {
            OpenInBrowser(e.Uri);
            return;
        }
        using var deferral = e.GetDeferral();
        // The page stays connected to the one that opened it: the export workspace gets its model there
        e.NewWindow = await new ViewerWindow(environment).OpenAsync();
    }

    static void OpenInBrowser(string address)
    {
        if (Uri.TryCreate(address, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https")
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        }
    }

    /// <summary>Leaves the page first: it may ask, e.g. during an export. The window closes when the page is gone.</summary>
    protected override async void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        var mustClose = e.CloseReason is CloseReason.WindowsShutDown or CloseReason.ApplicationExitCall;
        if (pageClosed || mustClose || webView.CoreWebView2 is not { } page)
        {
            return;
        }
        e.Cancel = true;
        if (closing)
        {
            return;
        }
        closing = true;
        var answer = page.ExecuteScriptAsync("0");
        var responds = await Task.WhenAny(answer, Task.Delay(TimeSpan.FromSeconds(5))) == answer;
        if (IsDisposed)
        {
            return;
        }
        if (responds)
        {
            page.Navigate(EmptyPage);
        }
        else if (MessageBox.Show(this, "The viewer is busy or doesn't respond. Close it anyway?", Text,
            MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes)
        {
            ClosePage();
        }
        closing = false;
    }

    void ClosePage()
    {
        pageClosed = true;
        Close();
    }

    /// <summary>The app ends with its last window: the export workspace can outlive the viewer's.</summary>
    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        base.OnFormClosed(e);
        if (Application.OpenForms.Cast<Form>().All(form => form == this))
        {
            Application.Exit();
        }
    }
}
