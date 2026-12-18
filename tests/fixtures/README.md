Synthetic test fixtures, containing no user documents:

- `qr.png`: QR encoding `qr-private-data-74981`, generated with OpenCV's QR encoder.
- `password.pdf`: one-page PDF containing `Encrypted test secret`, generated with PyMuPDF and AES-256 encryption. User password: `password`; owner password: `owner`.

Other test PDFs are created at runtime with pdf-lib. These files are never included in the static build.
