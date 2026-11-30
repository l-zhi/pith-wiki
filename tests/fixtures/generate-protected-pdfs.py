"""Regenerate synthetic PDFs with pypdf 6.10.2; not a test/runtime dependency.

The public fixture password is `fixture-password`, not an application credential.
No external document or user data is read.
"""
from pathlib import Path
from pypdf import PdfWriter, PdfReader
from pypdf.generic import DictionaryObject, NameObject, NumberObject, DecodedStreamObject

out = Path(__file__).parent
writer = PdfWriter()
page = writer.add_blank_page(width=300, height=200)
font = DictionaryObject({NameObject('/Type'): NameObject('/Font'),
                         NameObject('/Subtype'): NameObject('/Type1'),
                         NameObject('/BaseFont'): NameObject('/Helvetica')})
page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): writer._add_object(font)})})
stream = DecodedStreamObject()
stream.set_data(b'BT /F1 12 Tf 20 100 Td (Protected synthetic text) Tj ET')
page[NameObject('/Contents')] = writer._add_object(stream)
writer.encrypt('fixture-password', algorithm='AES-256')
writer.write(out / 'password-protected.pdf')
check = PdfReader(out / 'password-protected.pdf')
assert check.is_encrypted and check.decrypt('fixture-password')
assert check.pages[0].extract_text() == 'Protected synthetic text'

writer = PdfWriter()
page = writer.add_blank_page(width=300, height=200)
image = DecodedStreamObject()
image.set_data(bytes([0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 0]))
image.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Image'),
              NameObject('/Width'): NumberObject(2), NameObject('/Height'): NumberObject(2),
              NameObject('/ColorSpace'): NameObject('/DeviceRGB'), NameObject('/BitsPerComponent'): NumberObject(8)})
page[NameObject('/Resources')] = DictionaryObject({NameObject('/XObject'): DictionaryObject({NameObject('/Im1'): writer._add_object(image)})})
stream = DecodedStreamObject()
stream.set_data(b'q 100 0 0 100 20 20 cm /Im1 Do Q')
page[NameObject('/Contents')] = writer._add_object(stream)
writer.write(out / 'image-only.pdf')
check = PdfReader(out / 'image-only.pdf')
assert check.pages[0].extract_text() == ''
assert len(check.pages[0].images) == 1
