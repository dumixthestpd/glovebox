"""Prepare one private Glovebox host. The CA signing key exists only while issuing the leaf."""
import argparse
import hashlib
import ipaddress
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
from uuid import uuid4

NAME = "glovebox.home.arpa"


def payload(kind, suffix, title, **details):
    return dict(PayloadType=kind, PayloadVersion=1, PayloadUUID=str(uuid4()).upper(),
                PayloadIdentifier="local.glovebox.private." + suffix,
                PayloadDisplayName=title, **details)


def prepare(directory, address):
    ip = ipaddress.IPv4Address(address)
    if not any(ip in ipaddress.ip_network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")):
        raise ValueError("Provide the private address used by your mobile device.")
    if directory.exists() or directory.is_symlink():
        raise FileExistsError("Existing Glovebox certificate directory. Refusing to replace it.")
    directory.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory.parent) as temp:
        work = Path(temp)
        stage = work / "passkey"
        stage.mkdir(mode=0o700)

        def run(*args):
            subprocess.run(["openssl", *args], check=True, cwd=work, stdout=subprocess.DEVNULL)

        (work / "ca.cnf").write_text("""[req]
distinguished_name=dn
prompt=no
x509_extensions=ca
[dn]
CN=Glovebox Private Root
[ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
nameConstraints=critical,permitted;DNS:glovebox.home.arpa
""")
        (work / "leaf.ext").write_text("""basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:glovebox.home.arpa
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
""")
        for key in ("root.key", "passkey/key.pem"):
            run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key)
            (work / key).chmod(0o600)
        run("req", "-new", "-x509", "-sha256", "-days", "730", "-key", "root.key",
            "-config", "ca.cnf", "-out", "root.pem")
        run("req", "-new", "-key", "passkey/key.pem", "-subj", "/CN=" + NAME, "-out", "leaf.csr")
        run("x509", "-req", "-in", "leaf.csr", "-CA", "root.pem", "-CAkey", "root.key",
            "-CAcreateserial", "-days", "365", "-sha256", "-extfile", "leaf.ext", "-out", "passkey/cert.pem")
        (work / "root.key").unlink()
        run("verify", "-CAfile", "root.pem", "-purpose", "sslserver", "passkey/cert.pem")
        run("x509", "-in", "root.pem", "-outform", "der", "-out", "passkey/root.cer")
        cert = (stage / "root.cer").read_bytes()
        root = payload("com.apple.security.root", "root", "Glovebox Private Root",
                       PayloadCertificateFileName="Glovebox.cer", PayloadContent=cert)
        dns = payload("com.apple.dnsSettings.managed", "dns", "Glovebox private name",
                      DNSSettings=dict(DNSProtocol="HTTPS", ServerAddresses=[str(ip)],
                                       ServerURL=f"https://{NAME}:18443/dns-query",
                                       SupplementalMatchDomains=[NAME]))
        profile = payload("Configuration", "profile", "Glovebox private HTTPS",
                          PayloadDescription=f"Private certificate and DNS only for {NAME} on {ip}.",
                          PayloadRemovalDisallowed=False, PayloadContent=[root, dns])
        (stage / "Glovebox.mobileconfig").write_bytes(plistlib.dumps(profile))
        (stage / "address.txt").write_text(str(ip) + "\n")
        stage.rename(directory)
        return hashlib.sha256(cert).hexdigest().upper()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("address", help="Mac's private IPv4 address on the mobile network")
    os.umask(0o077)
    print("Glovebox root SHA-256", prepare(Path.home() / ".glovebox" / "passkey", parser.parse_args().address))
