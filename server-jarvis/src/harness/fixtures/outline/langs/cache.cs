class Cache {
  public int Size() { return 0; }
  public void Clear() {}
}

interface Clearable {
  void Clear();
}

record CacheEntry(string Key);
