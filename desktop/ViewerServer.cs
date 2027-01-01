using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace MsfsViewer;

/// <summary>Serves the viewer folder next to the .exe and the opened folders, on this PC only.</summary>
static class ViewerServer
{
    /// <summary>Fixed, because the viewer's settings, saved views and recent packages are kept per address.</summary>
    const int Port = 8018;

    public static readonly Uri Address = new($"http://127.0.0.1:{Port}/");

    /// <exception cref="IOException">The port is taken.</exception>
    public static WebApplication Start()
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            ContentRootPath = AppContext.BaseDirectory,
            WebRootPath = "viewer"
        });
        builder.Logging.ClearProviders(); // there is no console
        // A website whose name points to this PC must not reach the server
        builder.Configuration["AllowedHosts"] = Address.Host;
        builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, Port));

        var app = builder.Build();
        app.UseDefaultFiles();
        app.UseStaticFiles(new StaticFileOptions
        {
            ServeUnknownFileTypes = true,
            // Checked again on each load, so that an update is never mixed with old files
            OnPrepareResponse = context => context.Context.Response.Headers.CacheControl = "no-cache"
        });
        SharedFolders.Map(app);
        // Not on the window's thread, which the server's start would wait for
        Task.Run(() => app.StartAsync()).GetAwaiter().GetResult();
        return app;
    }

    /// <summary>Also true for the blob: addresses of files the viewer made.</summary>
    public static bool Owns(string address) =>
        Uri.TryCreate(address.StartsWith("blob:") ? address[5..] : address, UriKind.Absolute, out var uri) &&
        uri.GetLeftPart(UriPartial.Authority) == Address.GetLeftPart(UriPartial.Authority);
}
