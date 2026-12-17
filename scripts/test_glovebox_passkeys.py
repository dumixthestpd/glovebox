import plistlib
import tempfile
import unittest
from pathlib import Path

from glovebox_passkeys import prepare


class PrivateProfile(unittest.TestCase):
    def test_split_dns_and_isolated_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "passkey"
            with self.assertRaises(ValueError):
                prepare(directory, "8.8.8.8")
            prepare(directory, "10.0.0.7")
            with self.assertRaises(FileExistsError):
                prepare(directory, "10.0.0.7")
            profile = (directory / "Glovebox.mobileconfig").read_bytes()
            self.assertNotIn(b"PRIVATE KEY", profile)
            root, dns = plistlib.loads(profile)["PayloadContent"]
            self.assertEqual(root["PayloadType"], "com.apple.security.root")
            self.assertEqual(dns["DNSSettings"]["ServerAddresses"], ["10.0.0.7"])
            self.assertEqual(dns["DNSSettings"]["SupplementalMatchDomains"], ["glovebox.home.arpa"])
            self.assertEqual((directory / "key.pem").stat().st_mode & 0o777, 0o600)
            self.assertEqual(sorted(f.name for f in directory.iterdir()),
                             ["Glovebox.mobileconfig", "address.txt", "cert.pem", "key.pem", "root.cer"])


if __name__ == "__main__":
    unittest.main()
