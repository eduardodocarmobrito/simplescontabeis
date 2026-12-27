# Le (OCR do Windows) um pedaco da tela. Cada linha da saida: x|y|largura|altura|texto (coordenadas de tela)
param([int]$x,[int]$y,[int]$w,[int]$h,[string]$saida,[int]$k=3)
$ErrorActionPreference='Stop'
$tmp=[IO.Path]::GetTempFileName()+'.png'
$linhas=New-Object Collections.Generic.List[string]
try{
Add-Type -AssemblyName System.Drawing,System.Runtime.WindowsRuntime
$null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime]
$m=([System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'})[0]
function Esperar($o,$t){$q=$m.MakeGenericMethod($t).Invoke($null,@($o));$q.Wait();$q.Result}
$tela=New-Object Drawing.Bitmap $w,$h
$g=[Drawing.Graphics]::FromImage($tela);$g.CopyFromScreen($x,$y,0,0,$tela.Size);$g.Dispose()
$motor=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
foreach($sinal in 1,-1){
  $d=if($sinal -eq 1){0}else{1}
  $a=[single](0.333*$sinal);$z=[single]0;$u=[single]1
  $cm=New-Object Drawing.Imaging.ColorMatrix
  foreach($c in 0..2){foreach($l in 0..2){$cm.PSObject.Properties["Matrix$l$c"].Value=$a}}
  $cm.Matrix40=$d;$cm.Matrix41=$d;$cm.Matrix42=$d
  $at=New-Object Drawing.Imaging.ImageAttributes;$at.SetColorMatrix($cm)
  $b=New-Object Drawing.Bitmap ($w*$k),($h*$k)
  $g=[Drawing.Graphics]::FromImage($b);$g.InterpolationMode='HighQualityBicubic'
  $g.DrawImage($tela,(New-Object Drawing.Rectangle 0,0,($w*$k),($h*$k)),0,0,$w,$h,'Pixel',$at);$g.Dispose()
  $b.Save($tmp,[Drawing.Imaging.ImageFormat]::Png);$b.Dispose()
  $f=Esperar ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmp)) ([Windows.Storage.StorageFile])
  $s=Esperar ($f.OpenAsync(0)) ([Windows.Storage.Streams.IRandomAccessStream])
  $dec=Esperar ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $sb=Esperar ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $r=Esperar ($motor.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])
  $s.Dispose()
  foreach($li in $r.Lines){
    $rs=$li.Words|ForEach-Object{$_.BoundingRect}
    $x1=($rs|Measure-Object -Property X -Minimum).Minimum;$y1=($rs|Measure-Object -Property Y -Minimum).Minimum
    $x2=($rs|ForEach-Object{$_.X+$_.Width}|Measure-Object -Maximum).Maximum;$y2=($rs|ForEach-Object{$_.Y+$_.Height}|Measure-Object -Maximum).Maximum
    $linhas.Add(("{0}|{1}|{2}|{3}|{4}" -f [int]($x+$x1/$k),[int]($y+$y1/$k),[int](($x2-$x1)/$k),[int](($y2-$y1)/$k),$li.Text))
  }
}
}catch{$linhas.Add("0|0|0|0|ERRO-OCR "+$_.Exception.Message)}
finally{Remove-Item $tmp,($tmp -replace '\.png$','') -ErrorAction SilentlyContinue}
[IO.File]::WriteAllLines($saida,$linhas,(New-Object Text.UTF8Encoding $false))
