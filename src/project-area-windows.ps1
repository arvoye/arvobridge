param([string]$Root, [string]$Name, [string]$StateFile, [string]$ProjectId)
$ErrorActionPreference = 'Stop'

try {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class WorkbenchProjectDirectory : IDisposable {
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, LinkCount, IndexHigh, IndexLow;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct UnicodeName { public ushort Length, MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ObjectAttributes {
        public int Length;
        public IntPtr RootDirectory, Name;
        public uint Attributes;
        public IntPtr SecurityDescriptor, SecurityQualityOfService;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoStatus { public IntPtr Status, Information; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetDriveTypeW(string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo information);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool GetVolumeInformationByHandleW(SafeFileHandle file, StringBuilder volume, uint volumeLength,
        out uint serial, out uint maxNameLength, out uint flags, StringBuilder system, uint systemLength);
    [DllImport("kernel32.dll")]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, uint informationClass, ref byte delete, uint size);
    [DllImport("ntdll.dll")]
    private static extern int NtCreateFile(out IntPtr file, uint access, ref ObjectAttributes attributes, out IoStatus status,
        IntPtr size, uint fileAttributes, uint share, uint disposition, uint options, IntPtr extendedAttributes, uint length);

    private const uint ShareReadWrite = 3; // Holding these handles excludes DELETE access and directory renames.
    private readonly List<SafeFileHandle> parents = new List<SafeFileHandle>();
    private SafeFileHandle project;

    private static void VerifyDirectory(SafeFileHandle handle, string expected) {
        FileInfo info;
        const uint Directory = 0x10, ReparsePoint = 0x400;
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info) || (info.Attributes & (Directory | ReparsePoint)) != Directory)
            throw new IOException("UNSAFE");
        var actual = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandleW(handle, actual, (uint)actual.Capacity, 0);
        if (length == 0 || length >= actual.Capacity || !String.Equals(actual.ToString(), expected, StringComparison.OrdinalIgnoreCase))
            throw new IOException("UNSAFE");
    }

    private SafeFileHandle OpenParent(string path) {
        const uint ReadAttributes = 0x80, OpenExisting = 3, BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
        var handle = CreateFileW(path, ReadAttributes, ShareReadWrite, IntPtr.Zero, OpenExisting,
            BackupSemantics | OpenReparsePoint, IntPtr.Zero);
        parents.Add(handle);
        VerifyDirectory(handle, path);
        return handle;
    }

    private static SafeFileHandle CreateChild(SafeFileHandle parent, string name) {
        const uint CaseInsensitive = 0x40, DontReparse = 0x1000, DirectoryFile = 1, Synchronous = 0x20;
        const uint Delete = 0x10000, Synchronize = 0x100000, ReadAttributes = 0x80, FileCreate = 2;
        IntPtr buffer = Marshal.StringToHGlobalUni(name);
        IntPtr unicode = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeName)));
        try {
            var leaf = new UnicodeName { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)((name.Length + 1) * 2), Buffer = buffer };
            Marshal.StructureToPtr(leaf, unicode, false);
            var attributes = new ObjectAttributes { Length = Marshal.SizeOf(typeof(ObjectAttributes)), RootDirectory = parent.DangerousGetHandle(),
                Name = unicode, Attributes = CaseInsensitive | DontReparse };
            IntPtr handle;
            IoStatus info;
            int code = NtCreateFile(out handle, Delete | Synchronize | ReadAttributes, ref attributes, out info,
                IntPtr.Zero, 0, ShareReadWrite, FileCreate, DirectoryFile | Synchronous, IntPtr.Zero, 0);
            if (code == unchecked((int)0xC0000035) || code == unchecked((int)0xC000050B)) throw new IOException("CONFLICT");
            if (code != 0) throw new IOException("UNSAFE");
            return new SafeFileHandle(handle, true);
        } finally {
            Marshal.FreeHGlobal(unicode);
            Marshal.FreeHGlobal(buffer);
        }
    }

    public void Create(string root, string name) {
        if (!System.Text.RegularExpressions.Regex.IsMatch(root, @"^[A-Za-z]:\\.+") ||
            !System.Text.RegularExpressions.Regex.IsMatch(name, @"^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$") ||
            System.Text.RegularExpressions.Regex.IsMatch(name, @"^(CON|PRN|AUX|NUL|COM[0-9\u00B9\u00B2\u00B3]|LPT[0-9\u00B9\u00B2\u00B3])$", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            throw new IOException("UNSAFE");
        string volume = root.Substring(0, 3);
        if (GetDriveTypeW(volume) != 3) throw new IOException("UNSAFE");
        string path = @"\\?\" + volume;
        var parent = OpenParent(path);
        var fileSystem = new StringBuilder(32);
        uint serial, maxNameLength, flags;
        if (!GetVolumeInformationByHandleW(parent, null, 0, out serial, out maxNameLength, out flags, fileSystem, 32) || fileSystem.ToString() != "NTFS")
            throw new IOException("UNSAFE");
        foreach (string part in root.Substring(3).Split('\\')) {
            if (part.Length == 0 || part.EndsWith(".") || part.EndsWith(" ") || part.Contains(":")) throw new IOException("UNSAFE");
            path = Path.Combine(path, part);
            parent = OpenParent(path);
        }
        project = CreateChild(parent, name);
        try { VerifyDirectory(project, Path.Combine(path, name)); }
        catch { Rollback(); throw; }
    }

    public void Rollback() {
        byte delete = 1;
        if (!SetFileInformationByHandle(project, 4, ref delete, 1)) throw new IOException("ROLLBACK_FAILED");
        project.Dispose();
        project = null;
    }

    public void Dispose() {
        if (project != null) project.Dispose();
        for (int i = parents.Count - 1; i >= 0; --i) parents[i].Dispose();
    }
}
'@

    $directory = New-Object WorkbenchProjectDirectory
    $directory.Create($Root, $Name)
    [Console]::WriteLine('READY')
    $decision = [Console]::ReadLine()
    $keep = $decision -ceq 'keep'
    if ($null -eq $decision) {
        try {
            $saved = Get-Content -Raw -LiteralPath $StateFile -Encoding UTF8 | ConvertFrom-Json
            $target = Join-Path $Root $Name
            $keep = @($saved.projects | Where-Object { $_.id -ceq $ProjectId -and $_.cwd -ieq $target }).Count -eq 1
        } catch {}
    }
    if ($keep) { [Console]::WriteLine('KEPT') }
    else { $directory.Rollback(); [Console]::WriteLine('ROLLED_BACK') }
} catch {
    $cause = $_.Exception
    while ($cause.InnerException) { $cause = $cause.InnerException }
    if ($cause.Message -in 'CONFLICT', 'ROLLBACK_FAILED') { [Console]::WriteLine($cause.Message) }
    else { [Console]::WriteLine('UNSAFE') }
    exit 1
} finally {
    if ($directory) { $directory.Dispose() }
}
