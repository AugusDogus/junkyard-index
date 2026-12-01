"""Verify the single linux/amd64 image in the Stricker OCI tar without extracting it."""

import hashlib
import json
import re
import sys
import tarfile


def verify(path):
    with tarfile.open(path, mode="r:") as archive:
        names = archive.getnames()
        if len(set(names)) != len(names):
            raise ValueError("duplicate archive entries")

        def metadata(name):
            member = archive.getmember(name)
            if not member.isreg() or member.size > 1024 * 1024:
                raise ValueError("invalid OCI metadata")
            return json.load(archive.extractfile(member))

        def blob(descriptor):
            digest = descriptor["digest"]
            if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
                raise ValueError("invalid OCI digest")
            name = "blobs/sha256/" + digest[7:]
            member = archive.getmember(name)
            if not member.isreg() or member.size != descriptor["size"]:
                raise ValueError("invalid OCI blob size")
            with archive.extractfile(member) as stream:
                sha = hashlib.sha256()
                while chunk := stream.read(1024 * 1024):
                    sha.update(chunk)
            if sha.hexdigest() != digest[7:]:
                raise ValueError("invalid OCI blob contents")
            return name

        if metadata("oci-layout")["imageLayoutVersion"] != "1.0.0":
            raise ValueError("invalid OCI layout")
        descriptor, = metadata("index.json")["manifests"]
        if descriptor["mediaType"] != "application/vnd.oci.image.manifest.v1+json":
            raise ValueError("expected one OCI image manifest")
        manifest = metadata(blob(descriptor))
        config = metadata(blob(manifest["config"]))
        if config["architecture"] != "amd64" or config["os"] != "linux":
            raise ValueError("expected linux/amd64")
        if not manifest["layers"]:
            raise ValueError("empty canary image")
        for layer in manifest["layers"]:
            blob(layer)
        return descriptor["digest"]


if __name__ == "__main__":
    try:
        print(verify(sys.argv[1]))
    except (IndexError, KeyError, OSError, TypeError, ValueError, tarfile.TarError):
        sys.exit("Invalid Stricker OCI archive. Regenerate the single linux/amd64 image.")
