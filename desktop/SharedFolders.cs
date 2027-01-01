using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace MsfsViewer;

/// <summary>
/// The folders chosen in "Open folder…". The viewer reads them from the server, because the browser hides
/// .cfg files and can't read linked folders. They are remembered for the viewer's recent packages.
/// </summary>
static class SharedFolders
{
    sealed record Folder(string Id, string Path);

    /// <summary>More than the viewer lists: it keeps five, and not those without a package.</summary>
    const int MaxCount = 20;

    /// <summary>The viewer skips the same ones in folders it lists itself.</summary>
    static readonly string[] SkippedFolders = [".git", ".svn", "node_modules", "_temp"];

    static readonly Lock access = new();
    static string file = "";
    static List<Folder> folders = []; // the last opened one first

    /// <param name="dataFolder">The browser's: it also has the recent packages that use the addresses.</param>
    public static void Load(string dataFolder)
    {
        file = Path.Combine(dataFolder, "folders.json");
        try
        {
            folders = JsonSerializer.Deserialize<List<Folder>>(File.ReadAllText(file)) ?? [];
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            folders = []; // the first start, or damaged: the folders have to be chosen again
        }
    }

    /// <returns>The folder's address, the same each time.</returns>
    public static string Share(string path)
    {
        lock (access)
        {
            var folder = folders.Find(known => known.Path.Equals(path, StringComparison.OrdinalIgnoreCase))
                ?? new Folder(Guid.NewGuid().ToString("N"), path); // can't be guessed by other websites
            MoveToFront(folder);
            return $"{ViewerServer.Address}folders/{folder.Id}/";
        }
    }

    public static void Map(IEndpointRouteBuilder routes) =>
        routes.MapGet("/folders/{id}/{**path}", (string id, string? path, HttpResponse response) =>
        {
            Folder? folder;
            lock (access)
            {
                folder = folders.Find(known => known.Id == id);
                if (folder != null && string.IsNullOrEmpty(path))
                {
                    MoveToFront(folder);
                }
            }
            if (folder == null)
            {
                return Results.NotFound();
            }
            response.Headers.CacheControl = "no-store"; // the files are on this PC already, often several GB
            if (string.IsNullOrEmpty(path))
            {
                return Directory.Exists(folder.Path) ? Results.Json(List(folder.Path)) : Results.NotFound();
            }
            var root = Path.TrimEndingDirectorySeparator(folder.Path) + Path.DirectorySeparatorChar;
            var wanted = Path.GetFullPath(Path.Combine(root, path));
            return wanted.StartsWith(root, StringComparison.OrdinalIgnoreCase) && File.Exists(wanted)
                ? Results.File(wanted, "application/octet-stream", enableRangeProcessing: true)
                : Results.NotFound();
        });

    static void MoveToFront(Folder folder)
    {
        folders = [folder, .. folders.Where(other => other.Id != folder.Id).Take(MaxCount - 1)];
        try
        {
            File.WriteAllText(file, JsonSerializer.Serialize(folders));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // works until the app is closed
        }
    }

    /// <summary>All files below a folder, also in linked folders: add-on managers link packages into Community.</summary>
    static object List(string root)
    {
        var files = new List<string>();
        var failed = new List<string>();
        var queue = new Queue<(DirectoryInfo Folder, string Prefix, string[] Links)>();
        queue.Enqueue((new DirectoryInfo(root), "", []));
        while (queue.TryDequeue(out var next))
        {
            var (folder, prefix, links) = next;
            try
            {
                foreach (var entry in folder.EnumerateFileSystemInfos())
                {
                    if (entry is not DirectoryInfo child)
                    {
                        files.Add(prefix + entry.Name);
                        continue;
                    }
                    if (SkippedFolders.Contains(child.Name, StringComparer.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    var inside = links;
                    if (child.LinkTarget != null)
                    {
                        var target = child.ResolveLinkTarget(true)?.FullName ?? child.FullName;
                        if (links.Contains(target, StringComparer.OrdinalIgnoreCase) || IsInside(child.FullName, target))
                        {
                            continue; // leads back to a folder it is in
                        }
                        inside = [.. links, target];
                    }
                    queue.Enqueue((child, $"{prefix}{child.Name}/", inside));
                }
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                failed.Add($"{(prefix == "" ? "./" : prefix)}: {error.Message}");
            }
        }
        return new { files, failed };
    }

    static bool IsInside(string path, string folder) =>
        path.StartsWith(Path.TrimEndingDirectorySeparator(folder) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
}
