pg_dump for Windows
===================

pgconsole dumps a database, a schema or a table as SQL (File > Dump SQL File...) with
pg_dump. The files in resources\pg\bin are pg_dump.exe and the DLLs it needs, unchanged,
from EDB's PostgreSQL 19.0 binaries for Windows x64:
https://get.enterprisedb.com/postgresql/postgresql-19.0-4-windows-x64-binaries.zip

File                                    Software                 Licence                     Text
pg_dump.exe, libpq.dll                  PostgreSQL 19.0          PostgreSQL License          PostgreSQL.txt
libssl-3-x64.dll, libcrypto-3-x64.dll   OpenSSL 3                Apache License 2.0          OpenSSL-Apache-2.0.txt
zlib1.dll                               zlib                     zlib License                zlib.txt
liblz4.dll                              LZ4                      BSD 2-Clause License        lz4.txt
libzstd.dll                             Zstandard                BSD 3-Clause License        zstd.txt
libintl-8.dll                           GNU gettext 0.19.8.1     GNU LGPL                    LGPL-2.1.txt
libiconv-2.dll                          GNU libiconv 1.15        GNU LGPL                    LGPL-2.1.txt

libintl-8.dll and libiconv-2.dll are libraries under the GNU Lesser General Public License,
shipped as separate DLLs: you may replace them with your own build. Their source code:

  GNU gettext 0.19.8.1: https://ftp.gnu.org/pub/gnu/gettext/gettext-0.19.8.1.tar.gz
  GNU libiconv 1.15: https://ftp.gnu.org/pub/gnu/libiconv/libiconv-1.15.tar.gz
