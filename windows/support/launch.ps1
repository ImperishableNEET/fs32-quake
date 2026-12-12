param([switch] $PrepareOnly)

$ErrorActionPreference = 'Stop'
$template = Join-Path $PSScriptRoot 'FS32 Quake.html'
$cache = Join-Path ([IO.Path]::GetTempPath()) 'FS32 Quake Shareware'
$archiveHash = 'EC6C9D34B1AE0252AC0066045B6611A7919C2A0D78A3A66D9387A8F597553239'
$archive = Join-Path $PSScriptRoot 'quake106.zip'
if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
    $archive = Join-Path $cache 'quake106.zip'
    if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
        New-Item -ItemType Directory -Path $cache -Force | Out-Null
        $download = Join-Path $cache (([guid]::NewGuid().ToString('N')) + '.zip')
        try {
            Write-Host 'Downloading the original Quake 1.06 shareware archive...'
            Invoke-WebRequest -Uri 'https://www.gamers.org/pub/idgames/idstuff/quake/quake106.zip' -OutFile $download -UseBasicParsing
            if ((Get-FileHash -LiteralPath $download).Hash -ne $archiveHash) {
                throw 'The downloaded Quake 1.06 archive did not pass its integrity check.'
            }
            try {
                [IO.File]::Move($download, $archive)
            } catch [IO.IOException] {
                if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) { throw }
            }
        } finally {
            if (Test-Path -LiteralPath $download -PathType Leaf) {
                Remove-Item -LiteralPath $download
            }
        }
    }
}
if ((Get-FileHash -LiteralPath $archive).Hash -ne $archiveHash) {
    throw "The original Quake 1.06 archive did not pass its integrity check: $archive"
}

$version = "{0}-{1}" -f (Get-FileHash -LiteralPath $template).Hash, (Get-FileHash -LiteralPath $PSCommandPath).Hash
$runtime = Join-Path $cache "$version.html"
if (-not (Test-Path -LiteralPath $runtime -PathType Leaf)) {
    New-Item -ItemType Directory -Path $cache -Force | Out-Null
    $staging = Join-Path $cache ([guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $staging | Out-Null
    try {
        $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
        & $tar -xf $archive -C $staging resource.1
        if ($LASTEXITCODE -ne 0) { throw 'Could not open quake106.zip.' }
        & $tar -xf (Join-Path $staging 'resource.1') -C $staging ID1/PAK0.PAK
        if ($LASTEXITCODE -ne 0) { throw 'Could not extract Quake shareware data.' }
        $pak = Join-Path $staging 'ID1\PAK0.PAK'
        if ((Get-FileHash -LiteralPath $pak).Hash -ne '35A9C55E5E5A284A159AD2A62E0E8DEF23D829561FE2F54EB402DBC0A9A946AF') {
            throw 'Quake shareware data did not pass its integrity check.'
        }

        $base64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($pak))
        $page = [IO.File]::ReadAllText($template)
        $page = $page.Replace('<label>Quake data', '<label hidden>Quake data')
        $page = $page.Replace('Choose id1/pak0.pak. Include pak1.pak for the registered game.',
            'Quake 1.06 shareware is ready. Choose a starting map and press Play.')
        $separator = [char]0x00b7
        $page = $page.Replace("Quake $separator Field Station 32", "Quake Shareware $separator Field Station 32")
        $page = $page.Replace('</html>', @"
<script>
const sharewareFiles = new DataTransfer();
const sharewareBytes = Uint8Array.from(atob('$base64'), character => character.charCodeAt(0));
sharewareFiles.items.add(new File([sharewareBytes], 'pak0.pak'));
document.querySelector('input[type=file]').files = sharewareFiles.files;
</script>
</html>
"@)
        $draft = Join-Path $staging 'Quake Shareware.html'
        [IO.File]::WriteAllText($draft, $page)
        try {
            [IO.File]::Move($draft, $runtime)
        } catch [IO.IOException] {
            if (-not (Test-Path -LiteralPath $runtime -PathType Leaf)) { throw }
        }
    } finally {
        $resolvedCache = (Resolve-Path -LiteralPath $cache).Path
        $resolvedStaging = (Resolve-Path -LiteralPath $staging).Path
        if ((Split-Path -Parent $resolvedStaging) -eq $resolvedCache) {
            Remove-Item -LiteralPath $resolvedStaging -Recurse -Force
        }
    }
}

if ($PrepareOnly) {
    Write-Output $runtime
    return
}

$uri = ([uri] $runtime).AbsoluteUri
$firefox = Join-Path $env:ProgramFiles 'Mozilla Firefox\firefox.exe'
if (Test-Path -LiteralPath $firefox -PathType Leaf) {
    Start-Process -FilePath $firefox -ArgumentList '-new-tab', $uri
} else {
    Start-Process $uri
}
