$ErrorActionPreference = "Stop"

$ProjectDir = Split-Path -Parent $PSScriptRoot
$LauncherDir = $PSScriptRoot
$IconPath = Join-Path $LauncherDir "guardian.ico"
$CsPath = Join-Path $LauncherDir "GuardianLauncher.cs"
$LocalExePath = Join-Path $LauncherDir "IUT PPPoE Guardian.exe"
$DesktopDir = [Environment]::GetFolderPath("Desktop")
$DesktopExePath = Join-Path $DesktopDir "IUT PPPoE Guardian.exe"

Add-Type -AssemblyName System.Drawing

function New-GuardianBitmap([int]$Size) {
    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $s = [float]$Size

    # Rounded dark-slate badge background
    $pad = $s * 0.05
    $rectSize = $s - ($pad * 2)
    $radius = $s * 0.24
    $bgPath = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $radius * 2
    $bgPath.AddArc($pad, $pad, $d, $d, 180, 90)
    $bgPath.AddArc($pad + $rectSize - $d, $pad, $d, $d, 270, 90)
    $bgPath.AddArc($pad + $rectSize - $d, $pad + $rectSize - $d, $d, $d, 0, 90)
    $bgPath.AddArc($pad, $pad + $rectSize - $d, $d, $d, 90, 90)
    $bgPath.CloseFigure()

    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, 0)),
        (New-Object System.Drawing.PointF($s, $s)),
        [System.Drawing.Color]::FromArgb(255, 11, 19, 36),
        [System.Drawing.Color]::FromArgb(255, 18, 34, 62)
    )
    $g.FillPath($bgBrush, $bgPath)

    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(190, 56, 189, 248), [Math]::Max(1.0, $s * 0.035))
    $g.DrawPath($borderPen, $bgPath)

    # Shield silhouette
    $shield = New-Object System.Drawing.Drawing2D.GraphicsPath
    $cx = $s * 0.5
    $topY = $s * 0.17
    $sideX1 = $s * 0.23
    $sideX2 = $s * 0.77
    $shoulderY = $s * 0.26
    $midY = $s * 0.56
    $botY = $s * 0.84

    $shield.AddLine($cx, $topY, $sideX2, $shoulderY)
    $shield.AddBezier($sideX2, $shoulderY, $sideX2, $midY, $cx + ($s * 0.14), $s * 0.74, $cx, $botY)
    $shield.AddBezier($cx, $botY, $cx - ($s * 0.14), $s * 0.74, $sideX1, $midY, $sideX1, $shoulderY)
    $shield.CloseFigure()

    $shieldBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF($cx, $topY)),
        (New-Object System.Drawing.PointF($cx, $botY)),
        [System.Drawing.Color]::FromArgb(245, 16, 185, 129),
        [System.Drawing.Color]::FromArgb(245, 14, 165, 233)
    )
    $g.FillPath($shieldBrush, $shield)

    # Crisp white Wi-Fi arcs inside the shield
    $wifiPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(250, 255, 255, 255), [Math]::Max(1.4, $s * 0.055))
    $wifiPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $wifiPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round

    $wCenterY = $s * 0.62
    $r1 = $s * 0.13
    $r2 = $s * 0.23
    if ($Size -ge 24) {
        $g.DrawArc($wifiPen, $cx - $r2, $wCenterY - $r2, $r2 * 2, $r2 * 2, 222, 96)
    }
    $g.DrawArc($wifiPen, $cx - $r1, $wCenterY - $r1, $r1 * 2, $r1 * 2, 220, 100)

    $dotR = [Math]::Max(1.2, $s * 0.045)
    $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $g.FillEllipse($whiteBrush, $cx - $dotR, $wCenterY - $dotR, $dotR * 2, $dotR * 2)

    $whiteBrush.Dispose()
    $wifiPen.Dispose()
    $shieldBrush.Dispose()
    $shield.Dispose()
    $borderPen.Dispose()
    $bgBrush.Dispose()
    $bgPath.Dispose()
    $g.Dispose()
    return $bmp
}

# Build multi-resolution PNG-encoded Windows .ico (16, 32, 48, 64, 256)
$sizes = @(16, 32, 48, 64, 256)
$pngPayloads = New-Object System.Collections.Generic.List[byte[]]

foreach ($sz in $sizes) {
    $bmp = New-GuardianBitmap -Size $sz
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngPayloads.Add($ms.ToArray())
    $ms.Dispose()
    $bmp.Dispose()
}

$icoStream = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($icoStream)

# ICONDIR header
$bw.Write([uint16]0)
$bw.Write([uint16]1)
$bw.Write([uint16]$sizes.Count)

$offset = 6 + (16 * $sizes.Count)
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $sz = $sizes[$i]
    $bytes = $pngPayloads[$i]
    $dimByte = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
    $bw.Write($dimByte)            # width
    $bw.Write($dimByte)            # height
    $bw.Write([byte]0)             # color count
    $bw.Write([byte]0)             # reserved
    $bw.Write([uint16]1)           # planes
    $bw.Write([uint16]32)          # bit count
    $bw.Write([uint32]$bytes.Length)
    $bw.Write([uint32]$offset)
    $offset += $bytes.Length
}

for ($i = 0; $i -lt $sizes.Count; $i++) {
    $bw.Write($pngPayloads[$i])
}

$bw.Flush()
[System.IO.File]::WriteAllBytes($IconPath, $icoStream.ToArray())
$bw.Dispose()
$icoStream.Dispose()
Write-Host "Generated multi-resolution icon: $IconPath"

$CscPath = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $CscPath)) {
    $CscPath = "C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"
}

& $CscPath `
    /nologo `
    /optimize+ `
    /target:winexe `
    "/out:$LocalExePath" `
    "/win32icon:$IconPath" `
    "/resource:$IconPath,Guardian.ico" `
    /reference:System.dll `
    /reference:System.Core.dll `
    /reference:System.Drawing.dll `
    /reference:System.Management.dll `
    /reference:System.Windows.Forms.dll `
    "$CsPath"

if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}

Copy-Item -Path $LocalExePath -Destination $DesktopExePath -Force
Write-Host "Built standalone Desktop EXE: $DesktopExePath"
