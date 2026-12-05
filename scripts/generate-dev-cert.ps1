<#
.SYNOPSIS
  Generates a local CA and SAN-enabled server certificate for IsharaTools LAN mode (HTTPS/WSS).
.EXAMPLE
  .\scripts\generate-dev-cert.ps1 -LanIp 192.168.1.50
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$LanIp,

  [string]$OutDir = ".\certs",
  [int]$Days = 365
)

$ErrorActionPreference = "Stop"

$openssl = Get-Command openssl -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (-not $openssl) {
  $gitOpenSsl = "C:\Program Files\Git\usr\bin\openssl.exe"
  if (Test-Path $gitOpenSsl) {
    $openssl = $gitOpenSsl
  } else {
    throw "OpenSSL not found in PATH or '$gitOpenSsl'. Install OpenSSL or Git for Windows."
  }
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$caKey = Join-Path $OutDir "isharatools-ca.key"
$caCert = Join-Path $OutDir "isharatools-ca.crt"
$srvKey = Join-Path $OutDir "isharatools-server.key"
$srvCsr = Join-Path $OutDir "isharatools-server.csr"
$srvCert = Join-Path $OutDir "isharatools-server.crt"
$extFile = Join-Path $OutDir "isharatools-ext.cnf"

if (-not (Test-Path $caKey) -or -not (Test-Path $caCert)) {
  & $openssl genrsa -out $caKey 2048
  & $openssl req -x509 -new -nodes -key $caKey -sha256 -days ($Days * 2) `
    -subj "/CN=IsharaTools Local Dev CA" -out $caCert
}

@"
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage = digitalSignature, nonRepudiation, keyEncipherment, dataEncipherment
subjectAltName = @alt_names

[alt_names]
IP.1 = $LanIp
IP.2 = 127.0.0.1
DNS.1 = localhost
"@ | Set-Content -Path $extFile -Encoding ASCII

& $openssl genrsa -out $srvKey 2048
& $openssl req -new -key $srvKey -subj "/CN=IsharaTools ($LanIp)" -out $srvCsr
& $openssl x509 -req -in $srvCsr -CA $caCert -CAkey $caKey -CAcreateserial `
  -out $srvCert -days $Days -sha256 -extfile $extFile

Remove-Item -Force -ErrorAction SilentlyContinue $srvCsr, $extFile

Write-Host "Generated IsharaTools TLS certificates in $OutDir:"
Write-Host "  CA Cert (install/trust on Android Chrome): $caCert"
Write-Host "  Server Cert: $srvCert"
Write-Host "  Server Key : $srvKey"
