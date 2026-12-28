#!/bin/sh
set -eu
# All executables are from the pinned Debian image. Never call ldd on user files.
# Run each command separately. In Debian /bin/sh a successful sort at the end
# of a pipeline would hide missing dependencies and failed package queries.
export LC_ALL=C
inventory=/opt/pdf
case "$#" in
  0) ;;
  2) [ "$1" = --inventory ] || exit 2
     inventory=$2
     mkdir "$inventory" ;;
  *) exit 2 ;;
esac
work=$(mktemp -d)
trap 'rm -f "$work/ldd" "$work/paths" "$work/owners" "$work/sources" && rmdir "$work"' EXIT

ldd /usr/bin/pdfinfo /usr/bin/pdftotext /usr/bin/pdftoppm > "$work/ldd"
# Skip the three "/usr/bin/pdfinfo:" style headings and the kernel vDSO.
# Include the absolute ELF interpreter even when the line is indented.
awk '
  $2 == "=>" {
    if ($3 !~ /^\//) { print "Missing PDF engine dependency: " $1 > "/dev/stderr"; exit 1 }
    print $3
    next
  }
  $1 ~ /^\// && $1 !~ /:$/ { print $1 }
' "$work/ldd" > "$work/paths"
test -s "$work/paths"
sort -u -o "$work/paths" "$work/paths"
printf '%s\n' poppler-utils > "$work/owners"
while IFS= read -r path; do
  real=$(readlink -f "$path")
  owner=
  # dpkg lists some paths before /usr merge, others after it.
  for candidate in "$real" "$path" "/usr$path" "${path#/usr}" "${real#/usr}"; do
    if match=$(dpkg-query -S "$candidate" 2>/dev/null); then
      # usrmerge may list a diversion without listing the package here.
      owner=$(printf '%s\n' "$match" | awk -F: '/^[a-z0-9][a-z0-9.+-]*:/ { print $1; exit }')
      [ -n "$owner" ] && break
    fi
  done
  if [ -z "$owner" ]; then
    printf 'Unowned PDF engine dependency: %s\n' "$path" >&2
    exit 1
  fi
  printf '%s\n' "$owner" >> "$work/owners"
done < "$work/paths"
sort -u "$work/owners" > "$inventory/runtime-packages.txt"
while IFS= read -r package; do
  dpkg-query -W -f='${source:Package}=${source:Version}\n' "$package" >> "$work/sources"
done < "$inventory/runtime-packages.txt"
test -s "$work/sources"
sort -u "$work/sources" > "$inventory/source-packages.txt"
[ "$#" -eq 0 ] || exit 0

mkdir -p /opt/pdf/licenses/dependencies /opt/pdf/source
find /usr/share/doc -name copyright -type f -exec cp --parents -t /opt/pdf/licenses/dependencies/ '{}' +
cd /opt/pdf/source
chown _apt:root .
while IFS= read -r package; do
  apt-get source --download-only "$package"
done < /opt/pdf/source-packages.txt
chown -R root:root .
sha256sum ./* > /opt/pdf/source-sha256.txt
sha256sum -c --quiet /opt/pdf/source-sha256.txt
